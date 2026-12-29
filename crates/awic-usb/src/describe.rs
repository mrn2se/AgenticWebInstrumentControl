//! What a device *is*, in words, read from its descriptors and sysfs
//! (SPECIFICATION.md §4.1): the type shown in the tree, and the details
//! behind it.
//!
//! The type comes from the USB class codes, the driver the kernel bound, and
//! (for CMSIS-DAP, whose standard requires the name) the strings. There is no
//! VID:PID table here: naming specific instruments is the server's business.

use std::path::Path;

use nusb::DeviceInfo;

/// Everything about a device beyond its identity. All of it is best effort:
/// what cannot be read is absent, never guessed.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DeviceDetails {
    /// e.g. `"Serial port"`, `"Camera + audio"`. `None` when the descriptors
    /// say nothing more than "vendor specific".
    pub kind: Option<String>,
    pub serial: Option<String>,
    /// The USB version the device declares, e.g. `"2.0"`.
    pub usb_version: Option<String>,
    /// The most current it says it may draw, not a measurement.
    pub max_power_ma: Option<u32>,
    pub interfaces: Vec<InterfaceDetails>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct InterfaceDetails {
    pub number: u8,
    pub class: u8,
    pub subclass: u8,
    pub protocol: u8,
    /// The interface's own string, where it has one.
    pub name: Option<String>,
    /// The kernel driver bound to it. `"usbfs"` means a program (AWIC, for
    /// an instrument) is using it directly.
    pub driver: Option<String>,
}

/// Reads the details of an enumerated device. `sysfs` is
/// `/sys/bus/usb/devices`.
pub(crate) fn describe(info: &DeviceInfo, sysfs: &Path) -> DeviceDetails {
    let chain: Vec<String> = info.port_chain().iter().map(u8::to_string).collect();
    let id = format!("{}-{}", info.busnum(), chain.join("."));
    let mut interfaces: Vec<InterfaceDetails> = info
        .interfaces()
        .map(|i| InterfaceDetails {
            number: i.interface_number(),
            class: i.class(),
            subclass: i.subclass(),
            protocol: i.protocol(),
            name: i.interface_string().and_then(clean),
            driver: None,
        })
        .collect();
    let max_power_ma = read_sysfs(sysfs, &id, &mut interfaces);
    DeviceDetails {
        kind: kind_of(info.class(), info.product_string(), &interfaces),
        serial: info.serial_number().and_then(clean),
        usb_version: format_bcd(info.usb_version()),
        max_power_ma,
        interfaces,
    }
}

/// A descriptor string worth showing: trimmed, and not empty.
fn clean(s: &str) -> Option<String> {
    let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\0');
    (!s.is_empty()).then(|| s.to_string())
}

/// `0x0210` is USB 2.1.
fn format_bcd(bcd: u16) -> Option<String> {
    (bcd != 0).then(|| format!("{:x}.{:x}", bcd >> 8, (bcd >> 4) & 0xf))
}

/// Fills in each interface's bound driver and returns the declared maximum
/// current in mA (`bMaxPower`, which the kernel already scales).
fn read_sysfs(sysfs: &Path, id: &str, interfaces: &mut [InterfaceDetails]) -> Option<u32> {
    let device = sysfs.join(id);
    let attr = |name: &str| std::fs::read_to_string(device.join(name)).ok();
    if let Some(config) = attr("bConfigurationValue") {
        for i in interfaces {
            let link = sysfs.join(format!("{id}:{}.{}/driver", config.trim(), i.number));
            i.driver = std::fs::read_link(link)
                .ok()
                .and_then(|target| Some(target.file_name()?.to_str()?.to_string()));
        }
    }
    attr("bMaxPower")?.trim().strip_suffix("mA")?.parse().ok()
}

/// The device's type in words. A composite device names each distinct
/// function once, in interface order.
fn kind_of(
    device_class: u8,
    product: Option<&str>,
    interfaces: &[InterfaceDetails],
) -> Option<String> {
    if device_class == 0x09 {
        return Some("Hub".into());
    }
    let is_dap = |s: Option<&str>| s.is_some_and(|s| s.contains("CMSIS-DAP"));
    let mut found: Vec<&str> = Vec::new();
    if is_dap(product) {
        found.push("debug probe");
    }
    for i in interfaces {
        let function = if is_dap(i.name.as_deref()) {
            Some("debug probe")
        } else {
            function_of(i)
        };
        if let Some(f) = function {
            if !found.contains(&f) {
                found.push(f);
            }
        }
    }
    // Things a device has besides what it is for: a CMSIS-DAP v1 probe *is*
    // a HID device, and many boards carry a DFU interface at run time.
    for minor in ["firmware update (DFU)", "HID device"] {
        if found.len() > 1 {
            found.retain(|f| *f != minor);
        }
    }
    let kind = found.join(" + ");
    let mut chars = kind.chars();
    let first = chars.next()?;
    Some(first.to_uppercase().chain(chars).collect())
}

/// What one interface does, or `None` where its class does not say.
fn function_of(i: &InterfaceDetails) -> Option<&'static str> {
    // A vendor-specific interface says nothing by class, but the driver the
    // kernel chose for it does.
    match i.driver.as_deref() {
        Some("cp210x" | "ftdi_sio" | "ch341" | "pl2303" | "cdc_acm") => return Some("serial port"),
        Some("gs_usb" | "peak_usb" | "kvaser_usb") => return Some("CAN adapter"),
        _ => {}
    }
    Some(match (i.class, i.subclass, i.protocol) {
        (0x01, ..) => "audio",
        (0x02, 0x02, _) => "serial port",
        (0x02, 0x06 | 0x0a | 0x0c | 0x0d | 0x0e, _) => "network adapter",
        (0x03, 0x01, 0x01) => "keyboard",
        (0x03, 0x01, 0x02) => "mouse",
        (0x03, ..) => "HID device",
        (0x06, ..) => "imaging device",
        (0x07, ..) => "printer",
        (0x08, ..) => "storage",
        (0x0b, ..) => "smart card reader",
        (0x0e, ..) => "camera",
        (0xe0, 0x01, 0x01) => "Bluetooth adapter",
        (0xe0, 0x01, 0x03) => "network adapter",
        (0xe0, ..) => "wireless adapter",
        (0xfe, 0x01, _) => "firmware update (DFU)",
        (0xfe, 0x03, _) => "test instrument (USBTMC)",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn iface(class: u8, subclass: u8, protocol: u8) -> InterfaceDetails {
        InterfaceDetails {
            class,
            subclass,
            protocol,
            ..Default::default()
        }
    }

    fn with(driver: Option<&str>, name: Option<&str>, i: InterfaceDetails) -> InterfaceDetails {
        InterfaceDetails {
            driver: driver.map(Into::into),
            name: name.map(Into::into),
            ..i
        }
    }

    fn kind(product: &str, interfaces: &[InterfaceDetails]) -> Option<String> {
        kind_of(0, Some(product), interfaces)
    }

    #[test]
    fn single_function_devices_are_named_by_class() {
        assert_eq!(kind_of(9, None, &[iface(9, 0, 0)]).unwrap(), "Hub");
        assert_eq!(kind("", &[iface(8, 6, 0x50)]).unwrap(), "Storage");
        assert_eq!(kind("", &[iface(3, 1, 1)]).unwrap(), "Keyboard");
        // CDC-ACM's data interface adds nothing.
        let acm = [iface(2, 2, 1), iface(0x0a, 0, 0)];
        assert_eq!(kind("", &acm).unwrap(), "Serial port");
    }

    #[test]
    fn a_composite_device_names_each_function_once() {
        let webcam = [iface(0x0e, 1, 0), iface(0x0e, 2, 0), iface(1, 1, 0)];
        assert_eq!(kind("", &webcam).unwrap(), "Camera + audio");
    }

    #[test]
    fn a_vendor_specific_uart_is_recognised_by_its_driver() {
        let bridge = iface(0xff, 0, 0);
        assert_eq!(kind("CP2102", std::slice::from_ref(&bridge)), None);
        let bound = with(Some("cp210x"), None, bridge);
        assert_eq!(kind("CP2102", &[bound]).unwrap(), "Serial port");
    }

    #[test]
    fn cmsis_dap_probes_are_debug_probes_in_both_versions() {
        let serial = iface(2, 2, 1);
        let v1 = [iface(3, 0, 0), serial.clone()];
        assert_eq!(
            kind("Picoprobe CMSIS-DAP", &v1).unwrap(),
            "Debug probe + serial port"
        );
        let v2 = [
            with(None, Some("CMSIS-DAP v2 Interface"), iface(0xff, 0, 0)),
            serial,
        ];
        assert_eq!(
            kind("Debug Probe", &v2).unwrap(),
            "Debug probe + serial port"
        );
    }

    #[test]
    fn run_time_dfu_is_mentioned_only_when_it_is_all_there_is() {
        let dfu = iface(0xfe, 1, 1);
        assert_eq!(
            kind("", &[iface(2, 2, 1), dfu.clone()]).unwrap(),
            "Serial port"
        );
        assert_eq!(kind("", &[dfu]).unwrap(), "Firmware update (DFU)");
    }

    #[test]
    fn versions_and_strings_are_tidied() {
        assert_eq!(format_bcd(0x0200).as_deref(), Some("2.0"));
        assert_eq!(format_bcd(0x0210).as_deref(), Some("2.1"));
        assert_eq!(format_bcd(0), None);
        assert_eq!(clean(" abc\0").as_deref(), Some("abc"));
        assert_eq!(clean("  "), None);
    }

    #[test]
    fn power_and_drivers_come_from_sysfs_and_their_absence_is_not_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let device = dir.path().join("3-3.1");
        std::fs::create_dir(&device).unwrap();
        std::fs::write(device.join("bMaxPower"), "100mA\n").unwrap();
        std::fs::write(device.join("bConfigurationValue"), "1\n").unwrap();
        let bound = dir.path().join("3-3.1:1.0");
        std::fs::create_dir(&bound).unwrap();
        std::os::unix::fs::symlink("../../bus/usb/drivers/cdc_acm", bound.join("driver")).unwrap();

        let mut interfaces = [
            iface(2, 2, 1),
            InterfaceDetails {
                number: 1,
                ..iface(0xff, 0, 0)
            },
        ];
        assert_eq!(read_sysfs(dir.path(), "3-3.1", &mut interfaces), Some(100));
        assert_eq!(interfaces[0].driver.as_deref(), Some("cdc_acm"));
        assert_eq!(interfaces[1].driver, None);
        assert_eq!(read_sysfs(dir.path(), "3-9", &mut interfaces), None);
    }
}
