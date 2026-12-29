//! Finding Jellyfin servers on the home network (the sign-in screen's "Servers on your network").
//!
//! Jellyfin answers a UDP broadcast of "who is JellyfinServer?" on port 7359 with
//! {"Address": "http://192.168.1.20:8096", "Id": "...", "Name": "...", "EndpointAddress": null}.
//! The question goes out once per network adapter (a broadcast from a socket bound to that adapter's address leaves
//! through that adapter), so a PC with a VPN or Hyper-V adapter still asks the real home network. Nothing leaves the
//! local network. Answers are only suggestions: the page still checks the server before anything is saved.
//!
//! A server in Docker answers with its internal container address (172.17-31.x.x), which nobody else can reach: when
//! the answer's address is a bare IP that is not where the answer came from, the sender's IP is used with the answer's
//! scheme and port. A name (a reverse proxy's https://jellyfin.example.com) is kept as it is.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::time::{Duration, Instant};

const PORT: u16 = 7359;
const QUESTION: &[u8] = b"who is JellyfinServer?";
const MAX_SERVERS: usize = 16;

#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub name: String,
    pub address: String,
    pub id: String,
}

/// One answer, checked: an http(s) address, a name and an id, all of sensible length.
pub fn parse_reply(bytes: &[u8]) -> Option<Found> {
    if bytes.len() > 4096 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let text = |k: &str| v.get(k).and_then(|x| x.as_str()).map(|s| s.trim().to_string());
    let address = text("Address")?;
    let id = text("Id")?;
    let low = address.to_ascii_lowercase();
    if !(low.starts_with("http://") || low.starts_with("https://")) || address.len() > 200 || id.is_empty() || id.len() > 64 {
        return None;
    }
    if address.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let mut name = text("Name").filter(|n| !n.is_empty()).unwrap_or_else(|| "Jellyfin".into());
    name = name.chars().filter(|c| !c.is_control()).take(60).collect();
    Some(Found { name, address: address.trim_end_matches('/').to_string(), id })
}

/// The address to offer for an answer that came from `from` (see the Docker note at the top).
pub fn reachable(found: Found, from: IpAddr) -> Found {
    let (scheme, rest) = match found.address.split_once("://") {
        Some(x) => x,
        None => return found,
    };
    let host_port = rest.split('/').next().unwrap_or("");
    let path = &rest[host_port.len()..];
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') || h.ends_with(']') => (h, Some(p)),
        _ => (host_port, None),
    };
    let ip: Option<IpAddr> = host.trim_matches(|c| c == '[' || c == ']').parse().ok();
    match ip {
        Some(ip) if ip != from => {
            let host = match from {
                IpAddr::V6(v6) => format!("[{v6}]"),
                IpAddr::V4(v4) => v4.to_string(),
            };
            let port = port.map(|p| format!(":{p}")).unwrap_or_default();
            Found { address: format!("{scheme}://{host}{port}{path}"), ..found }
        }
        _ => found,
    }
}

/// The adapters' IPv4 addresses worth asking from (not loopback, not link-local), plus "any".
fn local_addresses() -> Vec<Ipv4Addr> {
    let mut out = vec![Ipv4Addr::UNSPECIFIED];
    if let Ok(list) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in list {
            if let std::net::IpAddr::V4(v4) = ip {
                if !v4.is_loopback() && !v4.is_link_local() && !out.contains(&v4) {
                    out.push(v4);
                }
            }
        }
    }
    out
}

/// Asks every adapter's network, collects answers for `wait`, repeats dropped (same server id at the same address).
/// Two different addresses for one id are both kept: the page follows a server to a new address only when the id has
/// exactly one, so a second device answering with someone else's id stops it instead of winning the race.
pub fn find(wait: Duration) -> Vec<Found> {
    let mut sockets = Vec::new();
    for ip in local_addresses() {
        let Ok(s) = UdpSocket::bind(SocketAddrV4::new(ip, 0)) else { continue };
        if s.set_broadcast(true).is_err() || s.set_nonblocking(true).is_err() {
            continue;
        }
        let mut targets = vec![SocketAddrV4::new(Ipv4Addr::BROADCAST, PORT)];
        if ip != Ipv4Addr::UNSPECIFIED {
            let o = ip.octets();
            targets.push(SocketAddrV4::new(Ipv4Addr::new(o[0], o[1], o[2], 255), PORT)); // the usual home /24
        } else if let Some(extra) = test_target() {
            targets.push(extra);
        }
        let mut sent = false;
        for t in targets {
            sent |= s.send_to(QUESTION, t).is_ok();
        }
        if sent {
            sockets.push(s);
        }
    }

    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut buf = [0u8; 4096];
    let end = Instant::now() + wait;
    while Instant::now() < end && found.len() < MAX_SERVERS {
        let mut got = false;
        for s in &sockets {
            while let Ok((n, from)) = s.recv_from(&mut buf) {
                got = true;
                if let Some(f) = parse_reply(&buf[..n]).map(|f| reachable(f, from.ip())) {
                    if seen.insert((f.id.clone(), f.address.to_ascii_lowercase())) {
                        found.push(f);
                    }
                }
            }
        }
        if !got {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    found.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    found
}

/// Debug builds only: HYLLFLIX_DISCOVERY_TARGET="127.0.0.1:7359" also asks there (a stand-in server for tests).
fn test_target() -> Option<SocketAddrV4> {
    if !cfg!(debug_assertions) {
        return None;
    }
    match std::env::var("HYLLFLIX_DISCOVERY_TARGET").ok()?.parse::<SocketAddr>().ok()? {
        SocketAddr::V4(a) => Some(a),
        _ => None,
    }
}

/// The page's "Servers on your network": [{name, address, id}], empty when none answered.
#[tauri::command]
pub async fn discover_servers() -> serde_json::Value {
    let list = tauri::async_runtime::spawn_blocking(|| find(Duration::from_millis(1500))).await.unwrap_or_default();
    crate::log::line(&format!("server discovery: {} found", list.len()));
    list.iter().map(|f| serde_json::json!({ "name": f.name, "address": f.address, "id": f.id })).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_jellyfin_answer() {
        let f = parse_reply(br#"{"Address":"http://192.168.1.20:8096/","Id":"abc123","Name":"Living Room","EndpointAddress":null}"#).unwrap();
        assert_eq!(f, Found { name: "Living Room".into(), address: "http://192.168.1.20:8096".into(), id: "abc123".into() });
    }

    #[test]
    fn docker_answers_get_the_real_address() {
        let f = |a: &str| Found { name: "n".into(), address: a.into(), id: "i".into() };
        let from: IpAddr = "192.168.1.20".parse().unwrap();
        assert_eq!(reachable(f("http://172.19.0.2:8096"), from).address, "http://192.168.1.20:8096");
        assert_eq!(reachable(f("http://172.19.0.2:8096/jellyfin"), from).address, "http://192.168.1.20:8096/jellyfin");
        assert_eq!(reachable(f("http://192.168.1.20:8096"), from).address, "http://192.168.1.20:8096");
        assert_eq!(reachable(f("https://jf.example.com"), from).address, "https://jf.example.com");
        assert_eq!(reachable(f("http://172.19.0.2"), from).address, "http://192.168.1.20");
    }

    #[test]
    fn refuses_odd_answers() {
        assert!(parse_reply(b"not json").is_none());
        assert!(parse_reply(br#"{"Address":"javascript:alert(1)","Id":"x","Name":"n"}"#).is_none());
        assert!(parse_reply(br#"{"Address":"http://a b","Id":"x","Name":"n"}"#).is_none());
        assert!(parse_reply(br#"{"Address":"http://1.2.3.4","Name":"no id"}"#).is_none());
        let unnamed = parse_reply(br#"{"Address":"https://jf.example.com","Id":"x","Name":""}"#).unwrap();
        assert_eq!(unnamed.name, "Jellyfin");
    }
}

#[cfg(test)]
mod live {
    /// `cargo test live_network -- --ignored --nocapture`: asks the real network.
    #[test]
    #[ignore]
    fn live_network() {
        let t = std::time::Instant::now();
        let list = super::find(std::time::Duration::from_millis(1500));
        println!("adapters asked from: {}", super::local_addresses().len());
        for f in &list {
            println!("found: {:?} at {} (id {} chars)", f.name, f.address.split("://").next().unwrap_or(""), f.id.len());
        }
        println!("{} server(s) in {:?}", list.len(), t.elapsed());
    }
}
