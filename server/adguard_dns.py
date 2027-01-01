"""Optional, process-local AdGuard DNS-over-HTTPS resolver for public destinations."""
import base64
import http.client
import ipaddress
import socket
import struct
from collections import OrderedDict
import threading
import time

SYSTEM_RESOLVE = socket.getaddrinfo
ENDPOINT_HOST = 'dns.adguard.com'
_cache = OrderedDict()
_lock = threading.Lock()


def _public_connect(address, timeout=5, source_address=None):
    host, port = address
    last = None
    for family, kind, proto, _, target in SYSTEM_RESOLVE(host, port, 0, socket.SOCK_STREAM):
        ip = ipaddress.ip_address(target[0].split('%', 1)[0])
        if not ip.is_global or ip.is_reserved or ip.is_multicast:
            continue
        sock = socket.socket(family, kind, proto)
        try:
            sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(target)
            return sock
        except OSError as exc:
            last = exc
            sock.close()
    raise last or OSError('AdGuard endpoint unavailable')


def _skip_name(packet, offset):
    while offset < len(packet):
        length = packet[offset]
        offset += 1
        if length == 0:
            return offset
        if length & 0xc0 == 0xc0:
            if offset >= len(packet):
                break
            return offset + 1
        if length > 63 or offset + length > len(packet):
            break
        offset += length
    raise ValueError('Invalid DNS response')


def _query(conn, hostname, qtype):
    labels = hostname.rstrip('.').encode('idna').split(b'.')
    if not labels or any(not label or len(label) > 63 for label in labels) or len(hostname) > 253:
        raise ValueError('Invalid DNS name')
    name = b''.join(bytes([len(label)]) + label for label in labels) + b'\0'
    packet = struct.pack('!HHHHHH', 0, 0x100, 1, 0, 0, 0) + name + struct.pack('!HH', qtype, 1)
    encoded = base64.urlsafe_b64encode(packet).rstrip(b'=').decode()
    conn.request('GET', '/dns-query?dns=' + encoded, headers={'Accept': 'application/dns-message'})
    response = conn.getresponse()
    data = response.read(65536)
    if response.status != 200 or len(data) < 12 or len(data) >= 65536:
        raise OSError('AdGuard DNS request failed')
    ident, flags, questions, answers, _, _ = struct.unpack_from('!HHHHHH', data)
    if ident or not flags & 0x8000 or flags & 0x0200 or flags & 15:
        raise OSError('AdGuard DNS lookup failed')
    offset = 12
    for _ in range(questions):
        offset = _skip_name(data, offset) + 4
    result = []
    for _ in range(answers):
        offset = _skip_name(data, offset)
        if offset + 10 > len(data):
            raise ValueError('Invalid DNS answer')
        kind, cls, ttl, length = struct.unpack_from('!HHIH', data, offset)
        offset += 10
        if offset + length > len(data):
            raise ValueError('Invalid DNS answer')
        if cls == 1 and kind == qtype and length in (4, 16):
            result.append((str(ipaddress.ip_address(data[offset:offset + length])), ttl))
        offset += length
    return result


def resolve(host, port, family=0, type=0, proto=0, flags=0):
    if not host:
        return SYSTEM_RESOLVE(host, port, family, type, proto, flags)
    if isinstance(host, bytes):
        host = host.decode('ascii')
    try:
        ipaddress.ip_address(host.split('%', 1)[0])
        return SYSTEM_RESOLVE(host, port, family, type, proto, flags)
    except ValueError:
        pass
    if not host or family not in (0, socket.AF_UNSPEC, socket.AF_INET, socket.AF_INET6):
        raise socket.gaierror('Unsupported DNS request')
    if flags & socket.AI_NUMERICHOST:
        raise socket.gaierror('Numeric address required')
    key = (host.lower(), family)
    with _lock:
        hit = _cache.get(key)
        if hit and hit[0] > time.monotonic():
            _cache.move_to_end(key)
            addresses = hit[1]
        else:
            addresses = None
            _cache.pop(key, None)
    if addresses is None:
        conn = http.client.HTTPSConnection(ENDPOINT_HOST, timeout=5)
        conn._create_connection = _public_connect
        answers = []
        try:
            if family in (0, socket.AF_UNSPEC, socket.AF_INET):
                answers.extend((socket.AF_INET, ip, ttl) for ip, ttl in _query(conn, host, 1))
            if family in (0, socket.AF_UNSPEC, socket.AF_INET6):
                answers.extend((socket.AF_INET6, ip, ttl) for ip, ttl in _query(conn, host, 28))
        except (OSError, ValueError, http.client.HTTPException, struct.error) as exc:
            raise socket.gaierror('AdGuard DNS lookup failed') from exc
        finally:
            conn.close()
        addresses = [(af, ip) for af, ip, _ in answers]
        ttl = min([60] + [ttl for _, _, ttl in answers])
        if addresses and ttl > 0:
            with _lock:
                _cache[key] = (time.monotonic() + ttl, addresses)
                _cache.move_to_end(key)
                while len(_cache) > 512:
                    _cache.popitem(last=False)
    records = []
    for af, ip in addresses:
        records.extend(SYSTEM_RESOLVE(ip, port, af, type or socket.SOCK_STREAM, proto, flags | socket.AI_NUMERICHOST)
                       if proto else SYSTEM_RESOLVE(ip, port, af, type or socket.SOCK_STREAM, 0, flags | socket.AI_NUMERICHOST))
    if not records:
        raise socket.gaierror('No DNS answers')
    return records
