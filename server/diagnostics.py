"""Map untrusted extractor errors to bounded, credential-free diagnostics."""


def classify_error(error: str) -> tuple[str, str, bool]:
    text = (error or '').lower()
    if 'non-public destination' in text:
        return 'unsafe_destination', 'The source points to a blocked network destination.', False
    if any(s in text for s in ('drm', 'sample-aes', 'contentprotection', 'protected media')):
        return 'protected', 'This source uses protected media. MOMO cannot download it.', False
    if any(s in text for s in ('sign in', 'login required', 'logged-in', 'private video', 'not a bot', 'cookies-from-browser')):
        return 'access_required', 'This source requires login or verification. Use a publicly accessible link.', False
    if any(s in text for s in ('403', 'forbidden', 'access denied')):
        return 'access_denied', 'The source denied access (HTTP 403). Check that the link is publicly available.', False
    if any(s in text for s in ('429', 'too many requests', 'rate limit')):
        return 'rate_limited', 'The source is rate limiting requests. Try again later.', True
    if any(s in text for s in ('timed out', 'timeout', 'connection reset', 'temporary failure', 'connection refused')):
        return 'network_timeout', 'The source connection failed or timed out. Retry later.', True
    if any(s in text for s in ('getaddrinfo', 'name resolution', 'resolve', 'dns')):
        return 'dns_failure', 'The source hostname could not be resolved.', True
    if any(s in text for s in ('404', 'not found', 'unavailable', 'removed', 'no longer available')):
        return 'not_found', 'The media may have been removed or is unavailable at this link.', False
    if 'unsupported url' in text or 'unsupported site' in text:
        return 'unsupported', 'This link type is not supported by the current extractor.', False
    if '<html' in text:
        return 'invalid_media', 'The source returned a web page instead of a supported media stream.', False
    if any(s in text for s in ('manifest', 'invalid data', 'format', 'html page')):
        return 'invalid_media', 'The source did not return a supported media stream.', False
    return 'extractor_failed', 'The extractor could not read this source. Check the public link and retry.', True
