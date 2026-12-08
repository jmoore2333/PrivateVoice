"""One-at-a-time model operations with per-operation cancellation (contract C4).

A ModelGate admits a single operation (generation, batch, load, unload) at a
time. A second request gets OperationBusy, which the API turns into HTTP 409.
Each operation carries its own cancel event, so cancelling one request can
never leak into the next one (the old global flag was cleared by every new
request).

Blocking work runs in a worker thread, so the event loop keeps serving
/health, progress polling and /cancel-generation while a model works.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

logger = logging.getLogger("tts_server")

# Operation kinds that /cancel-generation may stop.
CANCELLABLE_KINDS = frozenset({"generation", "batch"})

_PENDING, _RUNNING, _ABANDONED = "pending", "running", "abandoned"


class OperationBusy(Exception):
    """Another operation holds the gate. ``detail`` is user-facing."""

    def __init__(self, detail: str, current: "Operation"):
        super().__init__(detail)
        self.detail = detail
        self.current = current


class OperationCancelled(Exception):
    """The operation was cancelled before or while it ran."""


@dataclass
class Operation:
    kind: str
    description: str
    target: Optional[str] = None
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    result: concurrent.futures.Future = field(default_factory=concurrent.futures.Future)
    started_at: float = field(default_factory=time.monotonic)
    _state: str = _PENDING
    _state_lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def cancelled(self) -> bool:
        return self.cancel_event.is_set()

    def check_cancelled(self) -> None:
        if self.cancel_event.is_set():
            raise OperationCancelled()


class ModelGate:
    """Admits one operation at a time for one model slot."""

    def __init__(self, name: str, busy_messages: Optional[dict[str, str]] = None):
        self.name = name
        self._lock = threading.Lock()
        self._current: Optional[Operation] = None
        self._busy_messages = busy_messages or {}
        # Cancels that arrived (with an id) before their operation started.
        self._early_cancels: "OrderedDict[str, float]" = OrderedDict()

    # -- inspection ---------------------------------------------------------

    def current(self) -> Optional[Operation]:
        with self._lock:
            return self._current

    def busy_detail(self, op: Operation) -> str:
        return self._busy_messages.get(op.kind, f"Busy: {op.description}. Try again when it finishes.")

    # -- admission ----------------------------------------------------------

    def acquire(self, kind: str, description: str, *, target: Optional[str] = None,
                op_id: Optional[str] = None) -> Operation:
        with self._lock:
            if self._current is not None:
                raise OperationBusy(self.busy_detail(self._current), self._current)
            op = Operation(kind=kind, description=description, target=target)
            if op_id:
                op.id = op_id
                if self._early_cancels.pop(op_id, None) is not None:
                    op.cancel_event.set()
            self._current = op
            return op

    def release(self, op: Operation) -> None:
        with self._lock:
            if self._current is op:
                self._current = None

    # -- cancellation -------------------------------------------------------

    def cancel(self, op_id: Optional[str] = None, kinds=CANCELLABLE_KINDS) -> Optional[Operation]:
        """Signal the running operation. Returns it, or None if nothing matched.

        With ``op_id``, only that operation is cancelled; if it has not started
        yet, the cancel is remembered for a minute so it applies on arrival.
        """
        with self._lock:
            op = self._current
            if op is not None and op.kind in kinds and (op_id is None or op.id == op_id):
                op.cancel_event.set()
                return op
            if op_id:
                now = time.monotonic()
                self._early_cancels[op_id] = now
                while self._early_cancels and (
                    len(self._early_cancels) > 64
                    or now - next(iter(self._early_cancels.values())) > 60
                ):
                    self._early_cancels.popitem(last=False)
            return None

    def cancel_all(self) -> None:
        with self._lock:
            if self._current is not None:
                self._current.cancel_event.set()

    # -- execution ------------------------------------------------------------

    async def run(self, op: Operation, work: Callable[[Operation], Any]) -> Any:
        """Run ``work(op)`` in a worker thread; release the gate when it ends.

        If the awaiting request task is cancelled (client gone, server
        shutdown), the operation is cancelled too. A job that never started is
        released here; a running one is released by its worker on exit.
        """

        def worker() -> Any:
            with op._state_lock:
                if op._state == _ABANDONED:
                    return None
                op._state = _RUNNING
            try:
                op.check_cancelled()
                value = work(op)
            except BaseException as exc:
                op.result.set_exception(exc)
                raise
            else:
                op.result.set_result(value)
                return value
            finally:
                self.release(op)

        try:
            return await asyncio.to_thread(worker)
        except asyncio.CancelledError:
            op.cancel_event.set()
            with op._state_lock:
                if op._state == _PENDING:
                    op._state = _ABANDONED
                    abandoned = True
                else:
                    abandoned = False
            if abandoned:
                if not op.result.done():
                    op.result.set_exception(OperationCancelled())
                self.release(op)
            raise

    async def run_exclusive(self, kind: str, description: str, work: Callable[[Operation], Any], *,
                            target: Optional[str] = None, op_id: Optional[str] = None) -> Any:
        op = self.acquire(kind, description, target=target, op_id=op_id)
        return await self.run(op, work)
