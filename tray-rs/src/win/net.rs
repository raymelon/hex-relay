use std::io;
use std::mem::size_of;
use std::net::{Ipv4Addr, SocketAddr, TcpListener, ToSocketAddrs};
use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortOwner { pub pid: u32, pub local_addr: Ipv4Addr, pub port: u16 }
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Precheck { pub network_ok: bool, pub port_conflict: Option<String>, pub port_owner_pid: Option<u32> }

pub fn find_listening_port_owners(port: u16) -> io::Result<Vec<PortOwner>> {
    let mut size = 0u32;
    let mut last = 0u32;
    for _ in 0..4 {
        let mut buf = vec![0u8; size as usize];
        let ptr = if size == 0 { std::ptr::null_mut() } else { buf.as_mut_ptr() as *mut core::ffi::c_void };
        last = unsafe { GetExtendedTcpTable(ptr, &mut size, 0, 2, TCP_TABLE_OWNER_PID_LISTENER, 0) };
        if last == 0 {
            if size < 4 { return Ok(Vec::new()); }
            let count = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
            let mut out = Vec::new();
            let row_size = size_of::<MIB_TCPROW_OWNER_PID>();
            for i in 0..count {
                let off = 4 + i * row_size;
                if off + row_size > buf.len() { break; }
                let row: MIB_TCPROW_OWNER_PID = unsafe { std::ptr::read_unaligned(buf.as_ptr().add(off) as *const MIB_TCPROW_OWNER_PID) };
                let owner_port = u16::from_be(row.dwLocalPort as u16);
                if owner_port == port {
                    let addr = Ipv4Addr::from(u32::from_be(row.dwLocalAddr));
                    out.push(PortOwner { pid: row.dwOwningPid, local_addr: addr, port: owner_port });
                }
            }
            return Ok(out);
        }
        if last != 122 { return Err(io::Error::from_raw_os_error(last as i32)); }
        if size == 0 { size = 65536; }
    }
    Err(io::Error::from_raw_os_error(last as i32))
}

pub fn check_listen(host: &str, port: u16) -> Precheck {
    match find_listening_port_owners(port) {
        Ok(owners) if !owners.is_empty() => {
            let pid = owners[0].pid;
            return Precheck { network_ok: true, port_conflict: Some(format!("port {port} already in use by pid {pid}")), port_owner_pid: Some(pid) };
        }
        _ => {}
    }
    let addr_str = format!("{host}:{port}");
    let addrs: Vec<SocketAddr> = match addr_str.to_socket_addrs() { Ok(it) => it.collect(), Err(_) => return Precheck { network_ok: false, port_conflict: None, port_owner_pid: None } };
    if addrs.is_empty() { return Precheck { network_ok: false, port_conflict: None, port_owner_pid: None }; }
    match TcpListener::bind((host, port)) {
        Ok(listener) => { drop(listener); Precheck { network_ok: true, port_conflict: None, port_owner_pid: None } }
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => Precheck { network_ok: true, port_conflict: Some(format!("port {port} already in use")), port_owner_pid: None },
        Err(e) if e.kind() == io::ErrorKind::AddrNotAvailable => Precheck { network_ok: false, port_conflict: None, port_owner_pid: None },
        Err(_) => Precheck { network_ok: true, port_conflict: Some(format!("port {port} bind failed")), port_owner_pid: None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detects_free_busy_owner_pid_and_missing_address() {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap(); let p = l.local_addr().unwrap().port();
        let owners = find_listening_port_owners(p).expect("tcp owner table");
        assert!(owners.iter().any(|o| o.pid == std::process::id() && o.port == p), "owners={owners:?}");
        let busy = check_listen("127.0.0.1", p);
        assert!(busy.network_ok && busy.port_owner_pid == Some(std::process::id()));
        assert!(busy.port_conflict.unwrap().contains(&std::process::id().to_string()));
        drop(l);
        assert_eq!(check_listen("127.0.0.1", p), Precheck { network_ok: true, port_conflict: None, port_owner_pid: None });
        assert!(!check_listen("203.0.113.254", p).network_ok);
    }
}
