//! Hardware detection and the choice of PyTorch build ("torch variant").
//!
//! Each variant maps to one hash-locked dependency set staged at build time
//! as `resources/runtime/pylock.<id>.toml` (see scripts/stage-resources.sh).
//! Detection runs only for a first install, an explicit repair, or when a
//! marker predates [`TORCH_TARGET_GENERATION`]; never on a normal launch.

use super::process::hidden_command;

/// Bump whenever the hardware → variant mapping below changes, so existing
/// installs re-detect their hardware once on the next update.
/// Generation 1 was the pre-1.0.5 mapping (cu121/cu124/rocm6.2/Intel XPU).
pub const TORCH_TARGET_GENERATION: u32 = 2;

/// Environment variable that forces a variant (`mps`, `cpu`, `cu132`, `cu126`
/// or `rocm`), for troubleshooting and for the runtime install test.
pub const FORCE_VARIANT_ENV: &str = "PRIVATEVOICE_FORCE_TORCH_VARIANT";

/// Lowest NVIDIA driver branch for the CUDA 13.2 build (cu132).
pub const MIN_DRIVER_CU132: u32 = 580;
/// Lowest NVIDIA driver branch for the CUDA 12.6 build (cu126), via CUDA 12
/// minor-version compatibility: 525.60.13 on Linux, 528.33 on Windows.
pub const MIN_DRIVER_CU126: u32 = if cfg!(target_os = "windows") {
    528
} else {
    525
};

/// A PyTorch build the app can install.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TorchVariant {
    /// macOS Apple Silicon: the default PyPI torch, with MPS.
    Mps,
    /// CPU-only torch (Windows and Linux).
    Cpu,
    /// CUDA 13.2: NVIDIA Turing (sm_75) through Blackwell (sm_100, sm_120),
    /// driver R580 or newer. torch 2.14.1+cu132 ships sm_75 sm_80 sm_86 sm_90
    /// sm_100 sm_120.
    Cu132,
    /// CUDA 12.6: NVIDIA Maxwell through Hopper (sm_50 ... sm_90) on drivers
    /// older than R580. Best effort: this is PyTorch's final CUDA 12.6 line.
    Cu126,
    /// AMD ROCm 7.2 (Linux only).
    Rocm,
}

impl TorchVariant {
    pub const ALL: [TorchVariant; 5] = [
        TorchVariant::Mps,
        TorchVariant::Cpu,
        TorchVariant::Cu132,
        TorchVariant::Cu126,
        TorchVariant::Rocm,
    ];

    /// File-name and marker identifier.
    pub fn id(self) -> &'static str {
        match self {
            TorchVariant::Mps => "mps",
            TorchVariant::Cpu => "cpu",
            TorchVariant::Cu132 => "cu132",
            TorchVariant::Cu126 => "cu126",
            TorchVariant::Rocm => "rocm",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        let id = id.trim().to_ascii_lowercase();
        Self::ALL.into_iter().find(|v| v.id() == id)
    }

    /// Whether the build for this OS ships this variant.
    pub fn available_on_this_platform(self) -> bool {
        match self {
            TorchVariant::Mps => cfg!(all(target_os = "macos", target_arch = "aarch64")),
            TorchVariant::Cpu | TorchVariant::Cu132 | TorchVariant::Cu126 => {
                cfg!(any(target_os = "windows", target_os = "linux"))
            }
            TorchVariant::Rocm => cfg!(target_os = "linux"),
        }
    }

    /// GPU variants whose install is checked by running a tensor on the
    /// device (torch.cuda also drives ROCm/HIP).
    pub fn uses_cuda_api(self) -> bool {
        matches!(
            self,
            TorchVariant::Cu132 | TorchVariant::Cu126 | TorchVariant::Rocm
        )
    }

    pub fn default_display(self) -> &'static str {
        match self {
            TorchVariant::Mps => "Apple Silicon (MPS)",
            TorchVariant::Cpu => "CPU (no GPU acceleration)",
            TorchVariant::Cu132 => "NVIDIA GPU (CUDA 13.2)",
            TorchVariant::Cu126 => "NVIDIA GPU (CUDA 12.6)",
            TorchVariant::Rocm => "AMD GPU (ROCm 7.2)",
        }
    }
}

/// The detected hardware and the variant chosen for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GpuTarget {
    pub variant: TorchVariant,
    /// Human-readable description for the UI, e.g. "NVIDIA GeForce RTX 5070 (CUDA 13.2)".
    pub display: String,
    /// Why a GPU could not be used, shown to the user (e.g. driver too old).
    pub advisory: Option<String>,
}

impl GpuTarget {
    pub fn new(variant: TorchVariant) -> Self {
        Self {
            variant,
            display: variant.default_display().to_string(),
            advisory: None,
        }
    }

    /// Human-readable description of the detected hardware.
    pub fn display_name(&self) -> String {
        self.display.clone()
    }

    /// Variant identifier (also the marker's `gpu_target`).
    pub fn id(&self) -> String {
        self.variant.id().to_string()
    }
}

/// Detect the best supported PyTorch build for this machine.
///
/// - macOS Apple Silicon: MPS. Nothing is spawned.
/// - NVIDIA (nvidia-smi): CUDA build chosen from compute capability and driver.
/// - Linux AMD: ROCm only when `rocminfo` or `rocm-smi` works and reports a GPU.
/// - Everything else, including Intel GPUs and AMD on Windows: CPU.
///
/// `PRIVATEVOICE_FORCE_TORCH_VARIANT` overrides detection when it names a
/// variant this platform ships.
pub fn detect_gpu() -> GpuTarget {
    if let Some(forced) = forced_variant() {
        println!(
            "[env_manager::gpu] Using forced torch variant: {}",
            forced.id()
        );
        let mut target = GpuTarget::new(forced);
        target.display = format!("{} (forced)", forced.default_display());
        return target;
    }

    if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            println!("[env_manager::gpu] Detected Apple Silicon (MPS)");
            return GpuTarget::new(TorchVariant::Mps);
        }
        let mut target = GpuTarget::new(TorchVariant::Cpu);
        target.advisory = Some("Intel Macs are not supported.".to_string());
        return target;
    }

    if let Some(target) = detect_nvidia() {
        return target;
    }

    if cfg!(target_os = "linux") {
        if let Some(target) = detect_rocm() {
            return target;
        }
    }

    println!("[env_manager::gpu] No supported GPU detected, using CPU");
    GpuTarget::new(TorchVariant::Cpu)
}

/// The variant forced through [`FORCE_VARIANT_ENV`], if valid here.
pub fn forced_variant() -> Option<TorchVariant> {
    let raw = std::env::var(FORCE_VARIANT_ENV).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    match TorchVariant::from_id(&raw) {
        Some(v) if v.available_on_this_platform() => Some(v),
        _ => {
            println!(
                "[env_manager::gpu] Ignoring {}={:?}: not a variant this platform ships",
                FORCE_VARIANT_ENV, raw
            );
            None
        }
    }
}

/// Facts read from `nvidia-smi --query-gpu=name,compute_cap,driver_version`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NvidiaGpu {
    pub name: String,
    /// (major, minor), e.g. (12, 0) for an RTX 5070.
    pub compute_capability: Option<(u32, u32)>,
    /// Driver branch, e.g. 580 for "580.65.06" or 581 for "581.15".
    pub driver_major: Option<u32>,
}

fn detect_nvidia() -> Option<GpuTarget> {
    let nvidia_smi = if cfg!(target_os = "windows") {
        let program_files =
            std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".to_string());
        let fixed = format!(
            "{}\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
            program_files
        );
        if std::path::Path::new(&fixed).exists() {
            fixed
        } else {
            "nvidia-smi".to_string()
        }
    } else {
        "nvidia-smi".to_string()
    };

    let output = hidden_command(&nvidia_smi)
        .args([
            "--query-gpu=name,compute_cap,driver_version",
            "--format=csv,noheader",
        ])
        .output();
    let output = match output {
        Ok(o) if o.status.success() => o,
        Ok(o) => {
            println!(
                "[env_manager::gpu] nvidia-smi failed: {}",
                String::from_utf8_lossy(&o.stderr).trim()
            );
            return None;
        }
        Err(_) => return None,
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let gpus: Vec<NvidiaGpu> = stdout.lines().filter_map(parse_nvidia_smi_line).collect();
    let gpu = best_nvidia_gpu(&gpus)?;
    println!("[env_manager::gpu] nvidia-smi: {:?}", gpu);
    Some(select_nvidia_variant(gpu))
}

/// Parse one CSV line of nvidia-smi output.
pub fn parse_nvidia_smi_line(line: &str) -> Option<NvidiaGpu> {
    let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
    if parts.len() < 3 || parts[0].is_empty() {
        return None;
    }
    let compute_capability = parts[1]
        .split_once('.')
        .and_then(|(major, minor)| Some((major.trim().parse().ok()?, minor.trim().parse().ok()?)));
    let driver_major = parts[2]
        .split('.')
        .next()
        .and_then(|m| m.trim().parse().ok());
    Some(NvidiaGpu {
        name: parts[0].to_string(),
        compute_capability,
        driver_major,
    })
}

/// With several GPUs, use the newest architecture (all share one driver).
fn best_nvidia_gpu(gpus: &[NvidiaGpu]) -> Option<&NvidiaGpu> {
    gpus.iter()
        .max_by_key(|g| g.compute_capability.unwrap_or((0, 0)))
}

/// Map an NVIDIA GPU to a variant.
///
/// - Turing or newer (cc >= 7.5) on driver R580+: cu132.
/// - Blackwell (cc >= 10.0) on an older driver: CPU, and ask for a driver update
///   (cu126 has no Blackwell kernels).
/// - Maxwell through Hopper (cc 5.0 - 9.x) on driver R525/R528+: cu126.
/// - Anything else: CPU.
///
/// Setup then runs a tensor on the GPU and falls back to CPU if that fails.
pub fn select_nvidia_variant(gpu: &NvidiaGpu) -> GpuTarget {
    let cc = gpu.compute_capability.unwrap_or((0, 0));
    let driver = gpu.driver_major.unwrap_or(0);
    let cpu_with = |advisory: String| GpuTarget {
        variant: TorchVariant::Cpu,
        display: format!("CPU ({} not used)", gpu.name),
        advisory: Some(advisory),
    };

    if cc >= (7, 5) && driver >= MIN_DRIVER_CU132 {
        return GpuTarget {
            variant: TorchVariant::Cu132,
            display: format!("{} (CUDA 13.2)", gpu.name),
            advisory: None,
        };
    }
    if cc >= (10, 0) {
        return cpu_with(format!(
            "{} needs NVIDIA driver {} or newer for GPU acceleration (found {}). \
             Update the driver, then use Settings > Repair.",
            gpu.name,
            MIN_DRIVER_CU132,
            gpu.driver_major
                .map(|d| d.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ));
    }
    if cc >= (5, 0) && driver >= MIN_DRIVER_CU126 {
        return GpuTarget {
            variant: TorchVariant::Cu126,
            display: format!("{} (CUDA 12.6)", gpu.name),
            advisory: None,
        };
    }
    if cc >= (5, 0) {
        return cpu_with(format!(
            "{} needs NVIDIA driver {} or newer for GPU acceleration. \
             Update the driver, then use Settings > Repair.",
            gpu.name, MIN_DRIVER_CU126
        ));
    }
    cpu_with(format!(
        "{} is too old for current PyTorch CUDA builds.",
        gpu.name
    ))
}

/// ROCm only when its own tools run and report a GPU agent; a bare AMD
/// device in lspci (often an iGPU with no ROCm stack) is not enough.
fn detect_rocm() -> Option<GpuTarget> {
    if let Ok(output) = hidden_command("rocminfo").output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(name) = rocminfo_gpu_name(&text) {
                println!("[env_manager::gpu] rocminfo found GPU agent: {}", name);
                return Some(GpuTarget {
                    variant: TorchVariant::Rocm,
                    display: format!("{} (ROCm 7.2)", name),
                    advisory: None,
                });
            }
        }
    }
    if let Ok(output) = hidden_command("rocm-smi")
        .args(["--showproductname"])
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
            if text.contains("card series") || text.contains("gfx") {
                println!("[env_manager::gpu] rocm-smi reported a GPU");
                return Some(GpuTarget::new(TorchVariant::Rocm));
            }
        }
    }
    None
}

/// Name of the first GPU agent (one with a `gfx*` name) in rocminfo output.
pub fn rocminfo_gpu_name(text: &str) -> Option<String> {
    let mut is_gpu_agent = false;
    let mut marketing: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("Agent ") {
            if is_gpu_agent {
                break;
            }
            marketing = None;
        } else if let Some(value) = line.strip_prefix("Name:") {
            if value.trim().starts_with("gfx") {
                is_gpu_agent = true;
            }
        } else if let Some(value) = line.strip_prefix("Marketing Name:") {
            marketing = Some(value.trim().to_string());
        }
    }
    if is_gpu_agent {
        Some(marketing.unwrap_or_else(|| "AMD GPU".to_string()))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gpu(name: &str, cc: (u32, u32), driver: u32) -> NvidiaGpu {
        NvidiaGpu {
            name: name.to_string(),
            compute_capability: Some(cc),
            driver_major: Some(driver),
        }
    }

    #[test]
    fn variant_ids_round_trip() {
        for v in TorchVariant::ALL {
            assert_eq!(TorchVariant::from_id(v.id()), Some(v));
        }
        assert_eq!(TorchVariant::from_id(" CU132 "), Some(TorchVariant::Cu132));
        assert_eq!(TorchVariant::from_id("cuda-cu124"), None);
        assert_eq!(TorchVariant::from_id("intel-xpu"), None);
    }

    #[test]
    fn parses_nvidia_smi_lines() {
        assert_eq!(
            parse_nvidia_smi_line("NVIDIA GeForce RTX 5070, 12.0, 581.15"),
            Some(gpu("NVIDIA GeForce RTX 5070", (12, 0), 581))
        );
        assert_eq!(
            parse_nvidia_smi_line("Tesla V100-SXM2-16GB, 7.0, 525.60.13"),
            Some(gpu("Tesla V100-SXM2-16GB", (7, 0), 525))
        );
        let unknown = parse_nvidia_smi_line("Old GPU, [N/A], 470.82.01").unwrap();
        assert_eq!(unknown.compute_capability, None);
        assert_eq!(unknown.driver_major, Some(470));
        assert_eq!(parse_nvidia_smi_line(""), None);
        assert_eq!(parse_nvidia_smi_line("garbage"), None);
    }

    #[test]
    fn blackwell_on_r580_gets_cu132() {
        let t = select_nvidia_variant(&gpu("RTX 5070", (12, 0), 581));
        assert_eq!(t.variant, TorchVariant::Cu132);
        assert!(t.advisory.is_none());
    }

    #[test]
    fn blackwell_on_old_driver_falls_back_to_cpu_with_driver_advice() {
        let t = select_nvidia_variant(&gpu("RTX 5070", (12, 0), 572));
        assert_eq!(t.variant, TorchVariant::Cpu);
        let advice = t.advisory.unwrap();
        assert!(advice.contains("580"), "{}", advice);
    }

    #[test]
    fn turing_to_hopper_use_cu132_on_new_drivers_and_cu126_on_old() {
        for cc in [(7, 5), (8, 0), (8, 6), (8, 9), (9, 0)] {
            assert_eq!(
                select_nvidia_variant(&gpu("x", cc, 580)).variant,
                TorchVariant::Cu132
            );
            assert_eq!(
                select_nvidia_variant(&gpu("x", cc, 560)).variant,
                TorchVariant::Cu126
            );
        }
    }

    #[test]
    fn maxwell_pascal_volta_use_cu126_even_on_new_drivers() {
        for cc in [(5, 0), (5, 2), (6, 1), (7, 0)] {
            assert_eq!(
                select_nvidia_variant(&gpu("x", cc, 590)).variant,
                TorchVariant::Cu126,
                "cc {:?}",
                cc
            );
        }
    }

    #[test]
    fn too_old_driver_or_gpu_gets_cpu() {
        assert_eq!(
            select_nvidia_variant(&gpu("x", (8, 6), 470)).variant,
            TorchVariant::Cpu
        );
        assert_eq!(
            select_nvidia_variant(&gpu("Kepler", (3, 5), 590)).variant,
            TorchVariant::Cpu
        );
        let unknown = NvidiaGpu {
            name: "x".to_string(),
            compute_capability: None,
            driver_major: None,
        };
        assert_eq!(select_nvidia_variant(&unknown).variant, TorchVariant::Cpu);
    }

    #[test]
    fn picks_newest_architecture_among_several_gpus() {
        let gpus = vec![gpu("GTX 1080", (6, 1), 581), gpu("RTX 4090", (8, 9), 581)];
        assert_eq!(best_nvidia_gpu(&gpus).unwrap().name, "RTX 4090");
    }

    #[test]
    fn rocminfo_needs_a_gfx_agent() {
        let cpu_only = "Agent 1\n  Name: AMD Ryzen 9 7950X\n  Marketing Name: AMD Ryzen 9 7950X\n";
        assert_eq!(rocminfo_gpu_name(cpu_only), None);
        let with_gpu = "Agent 1\n  Name: AMD Ryzen 9 7950X\n  Marketing Name: AMD Ryzen 9\n\
                        Agent 2\n  Name: gfx1100\n  Marketing Name: Radeon RX 7900 XTX\n";
        assert_eq!(
            rocminfo_gpu_name(with_gpu),
            Some("Radeon RX 7900 XTX".to_string())
        );
    }

    #[test]
    fn variants_available_match_the_platform() {
        let mac = cfg!(all(target_os = "macos", target_arch = "aarch64"));
        assert_eq!(TorchVariant::Mps.available_on_this_platform(), mac);
        assert_eq!(
            TorchVariant::Cpu.available_on_this_platform(),
            !cfg!(target_os = "macos")
        );
        assert_eq!(
            TorchVariant::Rocm.available_on_this_platform(),
            cfg!(target_os = "linux")
        );
    }
}
