"""Validate each Python socket resolution, including redirects and media fragments."""
import ipaddress
import os
import socket
import http.client
import urllib.request
import adguard_dns


def resolve_public(*args, **kwargs):
    resolver = adguard_dns.resolve if os.environ.get('MOMO_DNS_PROVIDER', '').lower() == 'adguard' else adguard_dns.SYSTEM_RESOLVE
    return public_records(resolver(*args, **kwargs))


def public_records(records):
    """Keep only routable addresses when DNS returns mixed answers."""
    safe = []
    for record in records:
        try:
            address = ipaddress.ip_address(record[4][0].split('%', 1)[0])
        except ValueError:
            continue
        if address.is_global and not address.is_multicast and not address.is_reserved:
            safe.append(record)
    if not safe:
        raise OSError('Non-public destination blocked')
    return safe


def public_connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
    """Resolve once and connect only to the validated socket addresses."""
    host, port = address
    records = resolve_public(host, port, 0, socket.SOCK_STREAM)
    error = None
    for family, kind, protocol, _, sockaddr in records:
        sock = None
        try:
            sock = socket.socket(family, kind, protocol)
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            return sock
        except OSError as exc:
            error = exc
            if sock:
                sock.close()
    raise error or OSError('Connection failed')


class PublicHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = public_connection


class PublicHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = public_connection


class PublicHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(PublicHTTPConnection, req)


class PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(PublicHTTPSConnection, req, context=self._context)


def install_network_guard(*, allow_private=False):
    if allow_private:
        return
    def public_addresses(*args, **kwargs):
        return resolve_public(*args, **kwargs)

    socket.getaddrinfo = public_addresses


def restrict_yt_dlp(ydl):
    # These handlers can resolve addresses outside Python's guarded socket API.
    handlers = ydl._request_director.handlers
    handlers.pop("CurlCFFI", None)
    handlers.pop("Websockets", None)
