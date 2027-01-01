//! Read-only NVIDIA telemetry for the computer hosting the selected gateway.

use crate::AppState;
use crate::IrisState as State;
use serde::{Deserialize, Serialize};
use std::ffi::{c_char, c_void, CStr};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GpuDevice {
    index: u32,
    name: String,
    utilization: u32,
    memory_used_bytes: u64,
    memory_total_bytes: u64,
    temperature: Option<u32>,
}

impl GpuDevice {
    fn valid(&self) -> bool {
        !self.name.trim().is_empty()
            && self.utilization <= 100
            && self.memory_total_bytes > 0
            && self.memory_used_bytes <= self.memory_total_bytes
    }
}

const QUERY: &str = "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu";
const MIB: u64 = 1024 * 1024;

fn parse_smi(output: &str) -> Vec<GpuDevice> {
    output
        .lines()
        .filter_map(|line| {
            let fields: Vec<_> = line.split(',').map(str::trim).collect();
            let [index, name, utilization, used, total, temperature] = fields.as_slice() else {
                return None;
            };
            let device = GpuDevice {
                index: index.parse().ok()?,
                name: (*name).to_string(),
                utilization: utilization.parse().ok()?,
                memory_used_bytes: used.parse::<u64>().ok()?.checked_mul(MIB)?,
                memory_total_bytes: total.parse::<u64>().ok()?.checked_mul(MIB)?,
                temperature: temperature.parse().ok(),
            };
            device.valid().then_some(device)
        })
        .collect()
}

fn read_smi() -> Vec<GpuDevice> {
    let mut command = Command::new("nvidia-smi");
    command
        .args([QUERY, "--format=csv,noheader,nounits"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let Ok(mut child) = command.spawn() else {
        return Vec::new();
    };
    let stdout = child.stdout.take().expect("piped stdout");
    let (reader_tx, reader_rx) = std::sync::mpsc::channel();
    // Drain the pipe concurrently so a full pipe cannot prevent the child from exiting.
    let _reader = std::thread::spawn(move || {
        let mut output = String::new();
        if stdout.take(256 * 1024).read_to_string(&mut output).is_ok() {
            let _ = reader_tx.send(output);
        }
    });
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return if status.success() {
                    reader_rx
                        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                        .map(|s| parse_smi(&s))
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Vec::new();
            }
        }
    }
}

// NVML is loaded on demand so machines without NVIDIA drivers can run Iris normally.
// All functions and structures below use the documented NVML C ABI.
type Device = *mut c_void;
type Init = unsafe extern "C" fn() -> i32;
type Count = unsafe extern "C" fn(*mut u32) -> i32;
type Handle = unsafe extern "C" fn(u32, *mut Device) -> i32;
type Name = unsafe extern "C" fn(Device, *mut c_char, u32) -> i32;
type GetMemory = unsafe extern "C" fn(Device, *mut Memory) -> i32;
type GetUtilization = unsafe extern "C" fn(Device, *mut Utilization) -> i32;
type Temperature = unsafe extern "C" fn(Device, u32, *mut u32) -> i32;

#[repr(C)]
#[derive(Default)]
struct Memory {
    total: u64,
    free: u64,
    used: u64,
}
#[repr(C)]
#[derive(Default)]
struct Utilization {
    gpu: u32,
    memory: u32,
}

/// Wait before re-probing absent local GPU drivers (e.g. eGPU attach or driver install).
const PROBE_RETRY_INTERVAL: Duration = Duration::from_secs(300);

enum NvmlOutcome {
    Devices(Vec<GpuDevice>),
    Empty,
    Error,
}

struct NvmlSession {
    // Keep the loaded library alive until after Drop::drop calls nvmlShutdown.
    _library: libloading::Library,
    shutdown: Init,
    count: Count,
    handle: Handle,
    name: Name,
    memory: GetMemory,
    utilization: GetUtilization,
    temperature: Option<Temperature>,
}

impl Drop for NvmlSession {
    fn drop(&mut self) {
        unsafe {
            (self.shutdown)();
        }
    }
}

fn nvml_library() -> Option<libloading::Library> {
    #[cfg(windows)]
    {
        use std::path::PathBuf;
        let paths = [
            std::env::var_os("SystemRoot").map(|root| PathBuf::from(root).join("System32/nvml.dll")),
            std::env::var_os("ProgramFiles").map(|root| PathBuf::from(root).join("NVIDIA Corporation/NVSMI/nvml.dll")),
        ];
        paths.into_iter().flatten().find_map(|path| unsafe { libloading::Library::new(path).ok() })
    }
    #[cfg(not(windows))]
    unsafe { libloading::Library::new("libnvidia-ml.so.1").ok() }
}

impl NvmlSession {
    fn open() -> Option<Self> {
        let library = nvml_library()?;
        // SAFETY: each function pointer remains valid while `_library` is alive; Drop runs
        // `nvmlShutdown` before `_library` is dropped.
        unsafe {
            let init: Init = *library.get::<Init>(b"nvmlInit_v2\0").ok()?;
            let shutdown: Init = *library.get::<Init>(b"nvmlShutdown\0").ok()?;
            let count: Count = *library.get::<Count>(b"nvmlDeviceGetCount_v2\0").ok()?;
            let handle: Handle = *library.get::<Handle>(b"nvmlDeviceGetHandleByIndex_v2\0").ok()?;
            let name: Name = *library.get::<Name>(b"nvmlDeviceGetName\0").ok()?;
            let memory: GetMemory = *library.get::<GetMemory>(b"nvmlDeviceGetMemoryInfo\0").ok()?;
            let utilization: GetUtilization = *library.get::<GetUtilization>(b"nvmlDeviceGetUtilizationRates\0").ok()?;
            let temperature: Option<Temperature> = library.get::<Temperature>(b"nvmlDeviceGetTemperature\0").ok().map(|s| *s);
            if init() != 0 {
                return None;
            }
            Some(Self {
                _library: library,
                shutdown,
                count,
                handle,
                name,
                memory,
                utilization,
                temperature,
            })
        }
    }

    fn query(&self) -> NvmlOutcome {
        // SAFETY: `_library` is live and initialized; every pointer refers to an initialized
        // output buffer of the NVML-declared type.
        unsafe {
            let mut devices = 0;
            if (self.count)(&mut devices) != 0 {
                return NvmlOutcome::Error;
            }
            if devices == 0 {
                return NvmlOutcome::Empty;
            }
            let mut result = Vec::with_capacity(devices as usize);
            let mut any_error = false;
            for index in 0..devices {
                let mut device = std::ptr::null_mut();
                if (self.handle)(index, &mut device) != 0 {
                    any_error = true;
                    continue;
                }
                let mut label = [0 as c_char; 128];
                let mut mem = Memory::default();
                let mut util = Utilization::default();
                if (self.name)(device, label.as_mut_ptr(), label.len() as u32) != 0
                    || (self.memory)(device, &mut mem) != 0
                    || (self.utilization)(device, &mut util) != 0
                {
                    any_error = true;
                    continue;
                }
                label[127] = 0;
                let mut temp = 0;
                let temp_reading = self.temperature.and_then(|get| {
                    (get(device, 0, &mut temp) == 0).then_some(temp)
                });
                let reading = GpuDevice {
                    index,
                    name: CStr::from_ptr(label.as_ptr()).to_string_lossy().into_owned(),
                    utilization: util.gpu,
                    memory_used_bytes: mem.used,
                    memory_total_bytes: mem.total,
                    temperature: temp_reading,
                };
                if reading.valid() {
                    result.push(reading);
                }
            }
            if !result.is_empty() {
                NvmlOutcome::Devices(result)
            } else if any_error {
                NvmlOutcome::Error
            } else {
                NvmlOutcome::Empty
            }
        }
    }
}

trait GpuProbe {
    type Session;
    fn open_nvml(&mut self) -> Option<Self::Session>;
    fn query_nvml(&mut self, session: &mut Self::Session) -> NvmlOutcome;
    fn read_smi(&mut self) -> Vec<GpuDevice>;
}

struct SystemGpuProbe;

impl GpuProbe for SystemGpuProbe {
    type Session = NvmlSession;
    fn open_nvml(&mut self) -> Option<Self::Session> {
        NvmlSession::open()
    }
    fn query_nvml(&mut self, session: &mut Self::Session) -> NvmlOutcome {
        session.query()
    }
    fn read_smi(&mut self) -> Vec<GpuDevice> {
        read_smi()
    }
}

struct LocalGpuCache<P: GpuProbe> {
    probe: P,
    session: Option<P::Session>,
    nvml_retry_after: Option<Instant>,
    unavailable_until: Option<Instant>,
}

impl<P: GpuProbe> LocalGpuCache<P> {
    fn new(probe: P) -> Self {
        Self {
            probe,
            session: None,
            nvml_retry_after: None,
            unavailable_until: None,
        }
    }

    fn read(&mut self, now: Instant) -> Vec<GpuDevice> {
        if self.unavailable_until.is_some_and(|until| now < until) {
            return Vec::new();
        }

        let had_session = self.session.is_some();
        if !had_session && !self.nvml_retry_after.is_some_and(|until| now < until) {
            match self.probe.open_nvml() {
                Some(session) => {
                    self.session = Some(session);
                    self.nvml_retry_after = None;
                }
                None => {
                    self.nvml_retry_after = Some(now + PROBE_RETRY_INTERVAL);
                }
            }
        }

        if let Some(session) = self.session.as_mut() {
            match self.probe.query_nvml(session) {
                NvmlOutcome::Devices(devices) => {
                    self.unavailable_until = None;
                    return devices;
                }
                NvmlOutcome::Empty => {
                    // Do not keep NVML pinned when no GPUs are reported; fall back once.
                    self.session = None;
                    self.nvml_retry_after = Some(now + PROBE_RETRY_INTERVAL);
                }
                NvmlOutcome::Error => {
                    // Driver reset or transient error: shut down cleanly and retry once if reusing.
                    self.session = None;
                    if had_session {
                        if let Some(mut fresh) = self.probe.open_nvml() {
                            if let NvmlOutcome::Devices(devices) = self.probe.query_nvml(&mut fresh) {
                                self.session = Some(fresh);
                                self.nvml_retry_after = None;
                                self.unavailable_until = None;
                                return devices;
                            }
                        }
                    }
                    self.nvml_retry_after = Some(now + PROBE_RETRY_INTERVAL);
                }
            }
        }

        let smi = self.probe.read_smi();
        if !smi.is_empty() {
            self.unavailable_until = None;
            return smi;
        }
        self.unavailable_until = Some(now + PROBE_RETRY_INTERVAL);
        Vec::new()
    }
}

fn read_local() -> Vec<GpuDevice> {
    // Serialize driver access and keep one persistent NVML session across polls.
    static LOCAL_GPU: OnceLock<Mutex<LocalGpuCache<SystemGpuProbe>>> = OnceLock::new();
    let Ok(mut cache) = LOCAL_GPU
        .get_or_init(|| Mutex::new(LocalGpuCache::new(SystemGpuProbe)))
        .lock()
    else {
        return Vec::new();
    };
    cache.read(Instant::now())
}

fn parse_remote(raw: serde_json::Value) -> Vec<GpuDevice> {
    let Some(devices) = raw.get("gpus").and_then(|value| value.as_array()) else {
        return Vec::new();
    };
    let mut readings = Vec::new();
    for value in devices {
        if let Ok(device) = serde_json::from_value::<GpuDevice>(value.clone()) {
            if device.valid() && !readings.iter().any(|other: &GpuDevice| other.index == device.index) {
                readings.push(device);
            }
        }
    }
    readings
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_host_gpus(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<Vec<GpuDevice>, String> {
    let config = state.snapshot_config()?;
    let host = config
        .hosts
        .iter()
        .find(|host| host.id == host_id)
        .ok_or_else(|| "Unknown GPU host.".to_string())?;
    if crate::deploy::is_local_base_url(&host.base_url) {
        return Ok(tokio::task::spawn_blocking(read_local).await.unwrap_or_default());
    }
    if host.transport_mode() == crate::config::HostTransportMode::LocalNative {
        return Ok(Vec::new());
    }
    let response = tokio::time::timeout(
        Duration::from_secs(3),
        state.gateway.host_get_raw(&config, &host_id, "/api/iris/system/gpu", &[]),
    )
    .await;
    Ok(match response {
        Ok(Ok((200, raw))) => parse_remote(raw),
        _ => Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smi_parses_multiple_devices_and_omits_unsupported_rows() {
        let readings = parse_smi("0, NVIDIA Demo, 13, 5734, 32768, 48\n1, NVIDIA Demo, 98, 9, 10, N/A\n2, Unsupported, N/A, 0, 20, 0\n3, Invalid, 5, 21, 20, 30");
        assert_eq!(readings.len(), 2);
        assert_eq!(readings[0].memory_used_bytes, 5734 * MIB);
        assert_eq!(readings[1].temperature, None);
    }

    #[test]
    fn remote_omits_bad_devices_and_duplicate_indices() {
        let device = serde_json::json!({"index":0,"name":"Demo","utilization":13,"memoryUsedBytes":5,"memoryTotalBytes":32,"temperature":44});
        let mut invalid = device.clone();
        invalid["index"] = 1.into();
        invalid["utilization"] = 101.into();
        assert_eq!(parse_remote(serde_json::json!({"gpus":[device.clone(), invalid, device]})).len(), 1);
        assert!(parse_remote(serde_json::json!({})).is_empty());
    }

    fn sample_gpu(index: u32, util: u32) -> GpuDevice {
        GpuDevice {
            index,
            name: format!("Demo GPU {index}"),
            utilization: util,
            memory_used_bytes: 4 * 1024 * MIB,
            memory_total_bytes: 16 * 1024 * MIB,
            temperature: Some(50),
        }
    }

    struct MockSession {
        shutdowns: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Drop for MockSession {
        fn drop(&mut self) {
            self.shutdowns.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    struct MockProbe {
        open_enabled: bool,
        nvml_results: std::collections::VecDeque<NvmlOutcome>,
        smi_result: Vec<GpuDevice>,
        open_calls: usize,
        query_calls: usize,
        smi_calls: usize,
        shutdowns: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    impl MockProbe {
        fn new() -> Self {
            Self {
                open_enabled: true,
                nvml_results: std::collections::VecDeque::new(),
                smi_result: Vec::new(),
                open_calls: 0,
                query_calls: 0,
                smi_calls: 0,
                shutdowns: std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }
        }

        fn shutdown_calls(&self) -> usize {
            self.shutdowns.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl GpuProbe for MockProbe {
        type Session = MockSession;

        fn open_nvml(&mut self) -> Option<Self::Session> {
            self.open_calls += 1;
            self.open_enabled.then(|| MockSession {
                shutdowns: std::sync::Arc::clone(&self.shutdowns),
            })
        }

        fn query_nvml(&mut self, _session: &mut Self::Session) -> NvmlOutcome {
            self.query_calls += 1;
            self.nvml_results
                .pop_front()
                .unwrap_or_else(|| NvmlOutcome::Devices(vec![sample_gpu(0, 20), sample_gpu(1, 45)]))
        }

        fn read_smi(&mut self) -> Vec<GpuDevice> {
            self.smi_calls += 1;
            self.smi_result.clone()
        }
    }

    #[test]
    fn persistent_nvml_opens_once_and_reuses_handle_across_polls() {
        let mut cache = LocalGpuCache::new(MockProbe::new());
        let start = Instant::now();
        for tick in 0..20 {
            let devices = cache.read(start + Duration::from_secs(tick * 3));
            assert_eq!(devices.len(), 2);
        }
        assert_eq!(cache.probe.open_calls, 1);
        assert_eq!(cache.probe.shutdown_calls(), 0);
        assert_eq!(cache.probe.query_calls, 20);
        assert_eq!(cache.probe.smi_calls, 0);
    }

    #[test]
    fn nvml_driver_error_shuts_down_and_reinitializes_cleanly() {
        let mut probe = MockProbe::new();
        probe.nvml_results.push_back(NvmlOutcome::Devices(vec![sample_gpu(0, 15)]));
        probe.nvml_results.push_back(NvmlOutcome::Error);
        probe.nvml_results.push_back(NvmlOutcome::Devices(vec![sample_gpu(0, 35)]));
        let mut cache = LocalGpuCache::new(probe);
        let t0 = Instant::now();

        assert_eq!(cache.read(t0)[0].utilization, 15);
        assert_eq!(cache.probe.open_calls, 1);
        assert_eq!(cache.probe.shutdown_calls(), 0);

        // Simulated driver reset / TDR on second poll drops old handle and re-inits once.
        assert_eq!(cache.read(t0 + Duration::from_secs(3))[0].utilization, 35);
        assert_eq!(cache.probe.open_calls, 2);
        assert_eq!(cache.probe.shutdown_calls(), 1);
        assert_eq!(cache.probe.smi_calls, 0);

        // Subsequent polls keep reusing the recovered session.
        assert_eq!(cache.read(t0 + Duration::from_secs(6)).len(), 2);
        assert_eq!(cache.probe.open_calls, 2);
        assert_eq!(cache.probe.shutdown_calls(), 1);
    }

    #[test]
    fn nvml_failure_falls_back_to_smi_and_retries_nvml_after_cooldown() {
        let mut probe = MockProbe::new();
        probe.open_enabled = false;
        probe.smi_result = vec![sample_gpu(0, 60)];
        let mut cache = LocalGpuCache::new(probe);
        let t0 = Instant::now();

        for tick in 0..5 {
            let devices = cache.read(t0 + Duration::from_secs(tick * 6));
            assert_eq!(devices.len(), 1);
            assert_eq!(devices[0].utilization, 60);
        }
        // NVML was tried once and cooled down while nvidia-smi served readings.
        assert_eq!(cache.probe.open_calls, 1);
        assert_eq!(cache.probe.smi_calls, 5);

        // After cooldown, NVML recovers and nvidia-smi stops being spawned.
        cache.probe.open_enabled = true;
        let recovered = cache.read(t0 + PROBE_RETRY_INTERVAL);
        assert_eq!(recovered.len(), 2);
        assert_eq!(cache.probe.open_calls, 2);
        assert_eq!(cache.probe.smi_calls, 5);
    }

    #[test]
    fn non_nvidia_host_caches_negative_probe_and_recovers_after_interval() {
        let mut probe = MockProbe::new();
        probe.open_enabled = false;
        let mut cache = LocalGpuCache::new(probe);
        let t0 = Instant::now();

        // 20 streaming polls over 1 minute: only 1 initial probe, 0 repeated spawns.
        for tick in 0..20 {
            assert!(cache.read(t0 + Duration::from_secs(tick * 3)).is_empty());
        }
        assert_eq!(cache.probe.open_calls, 1);
        assert_eq!(cache.probe.smi_calls, 1);

        // After retry interval (e.g. driver installed or eGPU connected), recovery succeeds.
        cache.probe.open_enabled = true;
        let devices = cache.read(t0 + PROBE_RETRY_INTERVAL);
        assert_eq!(devices.len(), 2);
        assert_eq!(cache.probe.open_calls, 2);
        assert_eq!(cache.probe.smi_calls, 1);

        // Subsequent polls reuse the newly opened session.
        assert_eq!(cache.read(t0 + PROBE_RETRY_INTERVAL + Duration::from_secs(3)).len(), 2);
        assert_eq!(cache.probe.open_calls, 2);
    }

    #[test]
    fn zero_gpu_nvml_drops_session_and_backs_off() {
        let mut probe = MockProbe::new();
        probe.nvml_results.push_back(NvmlOutcome::Empty);
        let mut cache = LocalGpuCache::new(probe);
        let t0 = Instant::now();

        assert!(cache.read(t0).is_empty());
        assert_eq!(cache.probe.open_calls, 1);
        assert_eq!(cache.probe.shutdown_calls(), 1);
        assert_eq!(cache.probe.smi_calls, 1);

        // Further polls within cooldown do not re-open NVML or spawn nvidia-smi.
        for tick in 1..10 {
            assert!(cache.read(t0 + Duration::from_secs(tick * 6)).is_empty());
        }
        assert_eq!(cache.probe.open_calls, 1);
        assert_eq!(cache.probe.smi_calls, 1);
    }

    #[test]
    #[ignore = "read-only smoke test for a machine with NVIDIA drivers"]
    fn local_nvidia_read() {
        let devices = read_local();
        assert!(!devices.is_empty(), "No supported NVIDIA GPUs reported");
        assert!(devices.iter().all(GpuDevice::valid));
    }
}
