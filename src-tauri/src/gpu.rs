//! GPU and system-memory snapshot for the Models tab (VRAM fit estimates, "loaded on GPU" context).
//! Windows: DXGI adapters (dedicated VRAM + the OS-reported local budget/usage) and GlobalMemoryStatusEx.
//! Elsewhere: an empty report (the UI then shows "GPU info unavailable").

use crate::error::AppResult;
use serde::Serialize;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuAdapter {
    pub name: String,
    pub vendor_id: u32,
    /// Dedicated video memory in bytes (0 for most integrated GPUs).
    pub dedicated_vram: u64,
    /// System memory the adapter may share, in bytes.
    pub shared_memory: u64,
    /// OS budget for this process in the local (dedicated) segment; None when IDXGIAdapter3 is unavailable.
    pub budget: Option<u64>,
    /// Current usage of the local segment by this process (the budget is what's left to the app).
    pub current_usage: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub adapters: Vec<GpuAdapter>,
    pub total_ram: Option<u64>,
    pub available_ram: Option<u64>,
}

#[cfg(windows)]
fn query() -> GpuInfo {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter3, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
        DXGI_QUERY_VIDEO_MEMORY_INFO,
    };
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::core::Interface;

    let mut info = GpuInfo::default();

    // SAFETY: plain COM/Win32 calls with stack-owned out parameters.
    unsafe {
        let mut mem = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        if GlobalMemoryStatusEx(&mut mem).is_ok() {
            info.total_ram = Some(mem.ullTotalPhys);
            info.available_ram = Some(mem.ullAvailPhys);
        }

        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
            return info;
        };
        let mut i = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(i) {
            i += 1;
            let Ok(desc) = adapter.GetDesc1() else { continue };
            if desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                continue;
            }
            let len = desc.Description.iter().position(|&c| c == 0).unwrap_or(desc.Description.len());
            let mut a = GpuAdapter {
                name: String::from_utf16_lossy(&desc.Description[..len]).trim().to_string(),
                vendor_id: desc.VendorId,
                dedicated_vram: desc.DedicatedVideoMemory as u64,
                shared_memory: desc.SharedSystemMemory as u64,
                ..Default::default()
            };
            if let Ok(a3) = adapter.cast::<IDXGIAdapter3>() {
                let mut q = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
                if a3.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut q).is_ok() {
                    a.budget = Some(q.Budget);
                    a.current_usage = Some(q.CurrentUsage);
                }
            }
            info.adapters.push(a);
        }
    }
    info
}

#[cfg(not(windows))]
fn query() -> GpuInfo {
    GpuInfo::default()
}

/// Snapshot of GPUs (software adapters skipped) and physical RAM. Never fails; missing data is empty.
#[tauri::command(async)]
pub fn gpu_info() -> AppResult<GpuInfo> {
    Ok(query())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_info_returns_without_error() {
        let info = gpu_info().expect("gpu_info");
        for a in &info.adapters {
            assert!(!a.name.is_empty() || a.vendor_id != 0);
        }
        if let (Some(total), Some(avail)) = (info.total_ram, info.available_ram) {
            assert!(avail <= total);
        }
        // Serialises with camelCase keys for the frontend.
        let json = serde_json::to_string(&info).unwrap();
        eprintln!("gpu_info: {json}");
        assert!(json.contains("\"adapters\""));
        assert!(json.contains("totalRam"));
    }
}
