//! Read-only NVIDIA telemetry for the computer hosting the selected gateway.

use crate::AppState;
use crate::IrisState as State;
use serde::{Deserialize, Serialize};
use std::ffi::{c_char, c_void, CStr};
use std::io::Read;
use std::process::{Command, Stdio};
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

struct Shutdown<'a>(libloading::Symbol<'a, Init>);
impl Drop for Shutdown<'_> {
    fn drop(&mut self) {
        unsafe {
            (self.0)();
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

fn read_nvml() -> Option<Vec<GpuDevice>> {
    let library = nvml_library()?;
    // SAFETY: the library outlives all symbols and device handles, every pointer refers to
    // an initialized output buffer of the NVML-declared type, and shutdown follows init.
    unsafe {
        let init = library.get::<Init>(b"nvmlInit_v2\0").ok()?;
        let shutdown = library.get::<Init>(b"nvmlShutdown\0").ok()?;
        let count = library.get::<Count>(b"nvmlDeviceGetCount_v2\0").ok()?;
        let handle = library.get::<Handle>(b"nvmlDeviceGetHandleByIndex_v2\0").ok()?;
        let name = library.get::<Name>(b"nvmlDeviceGetName\0").ok()?;
        let memory = library.get::<GetMemory>(b"nvmlDeviceGetMemoryInfo\0").ok()?;
        let utilization = library.get::<GetUtilization>(b"nvmlDeviceGetUtilizationRates\0").ok()?;
        let temperature = library.get::<Temperature>(b"nvmlDeviceGetTemperature\0").ok();
        if init() != 0 {
            return None;
        }
        let _shutdown = Shutdown(shutdown);
        let mut devices = 0;
        if count(&mut devices) != 0 {
            return None;
        }
        let mut result = Vec::new();
        for index in 0..devices {
            let mut device = std::ptr::null_mut();
            if handle(index, &mut device) != 0 {
                continue;
            }
            let mut label = [0 as c_char; 128];
            let mut mem = Memory::default();
            let mut util = Utilization::default();
            if name(device, label.as_mut_ptr(), label.len() as u32) != 0
                || memory(device, &mut mem) != 0
                || utilization(device, &mut util) != 0
            {
                continue;
            }
            label[127] = 0;
            let mut temp = 0;
            let temp_reading = temperature.as_ref().and_then(|get| {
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
        Some(result)
    }
}

fn read_local() -> Vec<GpuDevice> {
    // Serialize driver access across windows and simultaneous host requests.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let Ok(_guard) = LOCK.lock() else {
        return Vec::new();
    };
    match read_nvml() {
        Some(devices) if !devices.is_empty() => devices,
        _ => read_smi(),
    }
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
    if !host.uses_legacy_http_api() {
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

    #[test]
    #[ignore = "read-only smoke test for a machine with NVIDIA drivers"]
    fn local_nvidia_read() {
        let devices = read_local();
        assert!(!devices.is_empty(), "No supported NVIDIA GPUs reported");
        assert!(devices.iter().all(GpuDevice::valid));
    }
}
