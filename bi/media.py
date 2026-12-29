"""Report assets are embedded in a version, never fetched from a URL."""

from base64 import b64decode
from binascii import Error
from io import BytesIO
import re
from urllib.parse import urlsplit

from django.core.exceptions import ValidationError
from PIL import Image


def web_link(value):
    if (not isinstance(value, str) or not 1 <= len(value) <= 512 or
            re.search(r'[\s\x00-\x1f\\<>"\x7f]', value)):
        raise ValidationError("Enter a valid HTTP or HTTPS link with up to 512 characters.")
    try:
        url = urlsplit(value)
        if url.scheme in ("https", "http") and url.hostname and not url.username and url.port != 0 and "@" not in url.netloc:
            return value
    except ValueError:
        pass
    raise ValidationError("Use an HTTP or HTTPS address without login details.")


def image_bytes(item):
    data = item.get("src")
    if not isinstance(data, str) or len(data) > 1400000:
        raise ValidationError("Choose a smaller image for this report.")
    mime, _, payload = data.partition(",")
    expected = {"data:image/png;base64": "PNG", "data:image/jpeg;base64": "JPEG"}.get(mime)
    if expected:
        try:
            raw = b64decode(payload, validate=True)
            with Image.open(BytesIO(raw), formats=[expected]) as image:
                if (image.width > 2000 or image.height > 2000 or image.width * image.height > 3000000
                        or getattr(image, "n_frames", 1) != 1):
                    raise ValidationError("Use a single image up to 2,000 pixels per side and 3 megapixels.")
                image.load()
                return raw, image.width * image.height
        except (OSError, ValueError, Error, SyntaxError, Image.DecompressionBombError):
            pass
    raise ValidationError("This image could not be opened. Choose a valid PNG or JPEG.")


def draw_image(pdf, image, bounds, fit):
    x, top, span, depth = bounds
    w, h = image.getSize()
    ratio = (max if fit == "cover" else min)(span / w, depth / h)
    width, height = (span, depth) if fit == "stretch" else (w * ratio, h * ratio)
    pdf.saveState()
    path = pdf.beginPath()
    path.rect(x, top - depth, span, depth)
    pdf.clipPath(path, stroke=0)
    pdf.drawImage(image, x+(span-width)/2, top-(depth+height)/2, width, height, mask="auto")
    pdf.restoreState()
