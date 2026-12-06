"""Retrieve image candidates from public product pages."""

import http.client
import ipaddress
import json
import re
import socket
import ssl
from html.parser import HTMLParser
from urllib.parse import parse_qsl, quote, urljoin, urlsplit


IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"}
TLS = ssl.create_default_context()


def public_target(url):
    if not isinstance(url, str) or not 0 < len(url) <= 4096 or any(ord(char) <= 32 for char in url):
        raise ValueError("Enter a valid web link.")
    parsed = urlsplit(url)
    ports = {"http": 80, "https": 443}
    port = ports.get(parsed.scheme)
    if not port or not parsed.hostname or parsed.username or parsed.password or parsed.port not in (None, port):
        raise ValueError("Use a public HTTP or HTTPS link.")
    host = parsed.hostname.encode("idna").decode("ascii")
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    public = []
    for family, kind, protocol, _, address in addresses:
        ip = ipaddress.ip_address(address[0].split("%", 1)[0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if not ip.is_global or ip.is_multicast:
            raise ValueError("Use a public web link.")
        entry = (family, kind, protocol, address)
        if entry not in public:
            public.append(entry)
    if not public:
        raise ValueError("The website could not be found.")
    target = quote(parsed.path or "/", safe="/%:@!$&'()*+,;=-._~")
    if parsed.query:
        target += "?" + quote(parsed.query, safe="/%?:@!$&'()*+,;=-._~")
    return host, port, public, target


def connect_address(addresses):
    failure = None
    for family, kind, protocol, address in addresses[:3]:
        sock = socket.socket(family, kind, protocol)
        sock.settimeout(4)
        try:
            sock.connect(address)
            return sock
        except OSError as error:
            failure = error
            sock.close()
    raise failure or OSError("Could not connect to the website.")


def fetch(url, *, page=False, listing=False):
    html_types = {"text/html", "application/xhtml+xml"}
    allowed = {"application/json"} if listing else html_types | IMAGE_TYPES if page else IMAGE_TYPES
    accept = "application/json" if listing else "text/html, application/xhtml+xml, image/*;q=0.9" if page else "image/*"
    for _ in range(5):
        host, port, addresses, target = public_target(url)
        connection = http.client.HTTPConnection(host, port, timeout=4)
        sock = connect_address(addresses)
        connection.sock = sock
        try:
            if port == 443:
                connection.sock = TLS.wrap_socket(sock, server_hostname=host)
            connection.request("GET", target, headers={
                "Accept": accept, "Accept-Encoding": "identity", "User-Agent": "OutfitBook/1.0",
            })
            response = connection.getresponse()
            with response:
                if response.status in (301, 302, 303, 307, 308):
                    location = response.getheader("Location")
                    if not location:
                        raise ValueError("The website returned an incomplete redirect.")
                    url = urljoin(url, location)
                    continue
                if response.status != 200:
                    raise ValueError("The website did not make this photo available.")
                mime = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
                if page and mime in IMAGE_TYPES:
                    return url, mime, b""
                if mime not in allowed:
                    raise ValueError("This link does not lead to a supported photo or product page.")
                if response.getheader("Content-Encoding", "identity").lower() != "identity":
                    raise ValueError("The website returned an unsupported download.")
                limit = 1_500_000 if page or listing else 8_000_000
                data = response.read(limit + 1)
                if not page and len(data) > limit:
                    raise ValueError("This photo is too large. Try uploading a screenshot.")
                return url, mime, data[:limit]
        finally:
            connection.close()
    raise ValueError("The website redirected too many times.")


def product_images(value):
    if isinstance(value, list):
        for child in value:
            yield from product_images(child)
    elif isinstance(value, dict):
        types = value.get("@type", [])
        types = [types] if isinstance(types, str) else types
        if isinstance(types, list) and "Product" in types:
            photos = value.get("image", [])
            for photo in photos if isinstance(photos, list) else [photos]:
                if isinstance(photo, str):
                    yield photo
                elif isinstance(photo, dict):
                    candidate = photo.get("contentUrl") or photo.get("url")
                    if isinstance(candidate, str):
                        yield candidate
        for key in ("@graph", "mainEntity", "itemListElement", "item"):
            if key in value:
                yield from product_images(value[key])


class ProductPage(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta = []
        self.products = []
        self.structured = None

    def handle_starttag(self, tag, attrs):
        data = dict(attrs)
        if tag == "meta":
            key = (data.get("property") or data.get("name") or data.get("itemprop") or "").lower()
            if key in ("og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src", "image"):
                self.meta.append(data.get("content"))
        elif tag == "link" and (data.get("rel") or "").lower() in ("image_src", "image"):
            self.meta.append(data.get("href"))
        elif tag == "script" and (data.get("type") or "").lower() == "application/ld+json":
            self.structured = []

    def handle_data(self, data):
        if self.structured is not None:
            self.structured.append(data)

    def handle_endtag(self, tag):
        if tag != "script" or self.structured is None:
            return
        try:
            self.products.extend(product_images(json.loads("".join(self.structured))))
        except (ValueError, RecursionError):
            pass
        finally:
            self.structured = None


def reformation_images(url):
    """Read the retailer's public color-specific media list."""
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.hostname not in ("thereformation.com", "www.thereformation.com"):
        return []
    match = re.search(r"/products/[^/]+/(\d{7})([A-Za-z0-9]{3})?\.html$", parsed.path)
    if not match:
        return []
    product, color = match.groups()
    for key, value in parse_qsl(parsed.query):
        if key.startswith(f"dwvar_{product}") and key.endswith("_color") and re.fullmatch(r"[A-Za-z0-9]{3}", value):
            color = value
            break
    if not color:
        return []
    host = "https://media.thereformation.com"
    _, _, data = fetch(f"{host}/image/list/{product}-{color.upper()}.json", listing=True)
    catalogue = json.loads(data)
    if not isinstance(catalogue, dict) or not isinstance(catalogue.get("resources"), list):
        return []
    photos = []
    for item in catalogue["resources"]:
        if not isinstance(item, dict) or not isinstance(item.get("metadata"), list):
            continue
        public_id, version = item.get("public_id", ""), item.get("version")
        metadata = {entry.get("external_id"): entry.get("value") for entry in item["metadata"] if isinstance(entry, dict)}
        if (item.get("type") != "upload" or not isinstance(public_id, str) or not public_id.startswith(f"PRD-SFCC/{product}/")
                or not re.fullmatch(r"[A-Za-z0-9_./-]+", public_id) or ".." in public_id
                or type(version) is not int or metadata.get("sfcc-view-type") != "large"):
            continue
        main = metadata.get("sfcc-is-main")
        position = metadata.get("sfcc-gallery-position")
        priority = 0 if isinstance(main, dict) and main.get("value") == "True" else 1
        photo = f"{host}/image/upload/f_jpg,c_limit,w_1000,q_auto/v{version}/{public_id}.jpg"
        photos.append((priority, position if type(position) is int else 999, photo))
    return [photo for _, _, photo in sorted(photos)[:5]]


def candidates(url):
    try:
        photos = reformation_images(url)
    except (ValueError, OSError, http.client.HTTPException):
        photos = []
    if photos:
        return photos
    resolved, mime, data = fetch(url, page=True)
    if mime in IMAGE_TYPES:
        return [resolved]
    page = ProductPage()
    page.feed(data.decode("utf-8", errors="replace"))
    found = []
    for candidate in page.products + page.meta:
        if not candidate:
            continue
        address = urljoin(resolved, candidate.strip()).split("#", 1)[0]
        if urlsplit(address).scheme in ("https", "http") and address not in found:
            found.append(address)
        if len(found) == 5:
            break
    return found
