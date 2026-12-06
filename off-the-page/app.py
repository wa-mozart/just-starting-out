#!/usr/bin/env python3
"""Local storage, Pinterest import, and HTTP entry point for Outfit Book."""

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date
from html import unescape
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import link_photos

APP = Path(__file__).resolve().parent
DEFAULT_EXPORT = Path.home() / "Desktop" / "pinterest"
PORT = 8765
WEAR_OUTCOMES = {"repeat": "Repeat", "rework": "Rework"}
PIN_START = re.compile(
    r'^\s*<a href="https?://(?:www\.)?pinterest\.com/pin/(\d+)/?"[^>]*>'
    r'[^<]*</a>\s*<br\s*/?>',
    re.MULTILINE,
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS outfits (
  id INTEGER PRIMARY KEY,
  pin_id TEXT UNIQUE,
  image_key TEXT,
  pin_date TEXT,
  import_hash TEXT,
  review_photo BLOB,
  name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  folders TEXT NOT NULL DEFAULT '[]',
  links TEXT NOT NULL DEFAULT '[]',
  piece TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'keep', 'maybe', 'pass')),
  queue INTEGER,
  week INTEGER,
  photo BLOB,
  photo_version INTEGER NOT NULL DEFAULT 0,
  styled_preview BLOB,
  styled_photo_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS review_history (
  id INTEGER PRIMARY KEY,
  outfit_id INTEGER NOT NULL REFERENCES outfits(id),
  previous_status TEXT NOT NULL,
  previous_queue INTEGER,
  batch_id INTEGER
);
CREATE TABLE IF NOT EXISTS catalogues (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS catalogue_history (
  id INTEGER PRIMARY KEY,
  changes TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS piece_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outfit_id INTEGER NOT NULL REFERENCES outfits(id) ON DELETE CASCADE,
  photo BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS piece_photos_by_outfit ON piece_photos(outfit_id);
"""
PUBLIC_FIELDS = (
    "id, pin_id, image_key, pin_date, name, note, folders, links, piece, "
    "status, queue, week, photo_version, styled_preview IS NOT NULL AS has_styled_preview, styled_photo_ids, "
    "import_hash IS NOT NULL AS has_review_photo"
)


def get_field(record, field):
    match = re.search(r"^\s*" + re.escape(field) + r":\s*([^<\r\n]*)", record, re.MULTILINE)
    return unescape(match[1].strip()) if match else ""


def extract_pins(export, board_id):
    pins = {}
    for page in sorted((export / "pins").glob("[0-9]*.html")):
        data = page.read_text(encoding="utf-8")
        anchors = list(PIN_START.finditer(data))
        for index, anchor in enumerate(anchors):
            end = anchors[index + 1].start() if index + 1 < len(anchors) else len(data)
            record = data[anchor.end():end]
            if get_field(record, "Board Id") != board_id:
                continue
            pin_id = anchor[1]
            raw_date = re.search(r"\d{4}[/\-]\d{2}[/\-]\d{2}", get_field(record, "Created at"))
            when = raw_date[0].replace("/", "-") if raw_date else ""
            image = get_field(record, "Image")
            image = image if re.fullmatch(r"[a-f0-9]{32}", image) else ""
            title = get_field(record, "Title")
            title = "" if title == "No data" or len(title) > 200 else title
            if pin_id not in pins or when > pins[pin_id][2]:
                pins[pin_id] = (pin_id, image, when, title)
    return sorted(pins.values(), key=lambda pin: (pin[2], int(pin[0])), reverse=True)


@contextmanager
def connect(path):
    connection = sqlite3.connect(path, timeout=8)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def initialize(path, export, board_id=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    with connect(path) as db:
        db.executescript(SCHEMA)
        outfits_columns = {row["name"] for row in db.execute("PRAGMA table_info(outfits)")}
        if "links" not in outfits_columns:
            db.execute("ALTER TABLE outfits ADD COLUMN links TEXT NOT NULL DEFAULT '[]'")
        if "styled_preview" not in outfits_columns:
            db.execute("ALTER TABLE outfits ADD COLUMN styled_preview BLOB")
        if "styled_photo_ids" not in outfits_columns:
            db.execute("ALTER TABLE outfits ADD COLUMN styled_photo_ids TEXT NOT NULL DEFAULT '[]'")
        if "import_hash" not in outfits_columns:
            db.execute("ALTER TABLE outfits ADD COLUMN import_hash TEXT")
        if "review_photo" not in outfits_columns:
            db.execute("ALTER TABLE outfits ADD COLUMN review_photo BLOB")
        db.execute("CREATE UNIQUE INDEX IF NOT EXISTS outfits_import_hash ON outfits(import_hash) WHERE import_hash IS NOT NULL")
        columns = {row["name"] for row in db.execute("PRAGMA table_info(review_history)")}
        if "previous_queue" not in columns:
            db.execute("ALTER TABLE review_history ADD COLUMN previous_queue INTEGER")
        if "batch_id" not in columns:
            db.execute("ALTER TABLE review_history ADD COLUMN batch_id INTEGER")
        for row in db.execute("SELECT DISTINCT folders FROM outfits WHERE folders <> '[]'"):
            for label in json.loads(row["folders"]):
                register_catalogue(db, label)
        export_seen = export / "pins"
        if board_id and export_seen.is_dir():
            db.executemany(
                "INSERT OR IGNORE INTO outfits (pin_id, image_key, pin_date, name) VALUES (?, ?, ?, ?)",
                extract_pins(export, board_id),
            )
        count = db.execute("SELECT COUNT(*) FROM outfits WHERE pin_id IS NOT NULL").fetchone()[0]
    print(f"{count:,} Pinterest pins in the library.", flush=True)


def convert_review_photo(source, output):
    if source.suffix.lower() in {".jpg", ".jpeg"}:
        try:
            from PIL import Image, ImageOps
        except ImportError as error:
            raise RuntimeError("Importing JPEG photos requires Python with Pillow.") from error
        with Image.open(source) as original:
            # iPhone JPEGs may contain auxiliary images. Decode the primary frame.
            photo = ImageOps.exif_transpose(original).convert("RGB")
            photo.thumbnail((2200, 2200), Image.Resampling.LANCZOS)
            photo.save(output, "JPEG", quality=85, icc_profile=original.info.get("icc_profile"))
        return
    heif_decoder = shutil.which("heif-convert") if source.suffix.lower() in {".heic", ".heif"} else None
    if heif_decoder:
        decoded = output.with_suffix(".decoded.jpg")
        result = subprocess.run([heif_decoder, "-q", "95", str(source), str(decoded)], capture_output=True)
        if result.returncode or not decoded.is_file():
            raise RuntimeError(f"Could not read {source.name}")
        convert_review_photo(decoded, output)
        return
    result = subprocess.run(
        ["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", "85",
         "-Z", "2200", str(source), "--out", str(output)],
        capture_output=True, check=False,
    )
    if result.returncode or not output.is_file():
        raise RuntimeError(f"Could not read {source.name}")


def import_photos(database, folder):
    paths = sorted(
        (path for path in folder.rglob("*") if path.is_file() and not path.is_symlink()
         and path.suffix.lower() in {".jpeg", ".jpg", ".png", ".heic", ".heif", ".webp"}),
        key=lambda path: (path.stat().st_mtime_ns, str(path)),
        reverse=True,
    )
    if not paths:
        raise SystemExit(f"No supported photos found in {folder}")

    with connect(database) as db:
        known = {row[0] for row in db.execute("SELECT import_hash FROM outfits WHERE import_hash IS NOT NULL")}
    inputs = []
    for path in paths:
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest not in known:
            inputs.append((path, digest))
            known.add(digest)

    with tempfile.TemporaryDirectory(prefix="outfit-import-") as temporary:
        def convert(entry):
            index, (source, digest) = entry
            output = Path(temporary) / f"{index}.jpg"
            convert_review_photo(source, output)
            return source.stem[:200], digest, output

        with ThreadPoolExecutor(max_workers=4) as pool:
            converted = list(pool.map(convert, enumerate(inputs)))
        imported = 0
        with connect(database) as db:
            db.execute("BEGIN IMMEDIATE")
            import_date = date.today().isoformat()
            for name, digest, output in converted:
                cursor = db.execute(
                    "INSERT OR IGNORE INTO outfits (name, import_hash, pin_date, review_photo) VALUES (?, ?, ?, ?)",
                    (name, digest, import_date, output.read_bytes()),
                )
                imported += cursor.rowcount
    print(f"{imported:,} photos added to Review. {len(paths) - imported:,} duplicates skipped.")


def serialize(row):
    item = dict(row)
    item["folders"] = json.loads(item["folders"])
    item["links"] = json.loads(item["links"])
    item["styled_photo_ids"] = json.loads(item["styled_photo_ids"])
    return item


def state(db):
    items = db.execute(
        f"SELECT {PUBLIC_FIELDS} FROM outfits ORDER BY pin_date DESC, length(pin_id) DESC, pin_id DESC, id"
    ).fetchall()
    return {"items": [serialize(item) for item in items], "canUndo": can_undo(db),
            "canUndoCatalogue": can_undo_catalogue(db),
            "catalogues": all_catalogues(db)}


def all_catalogues(db):
    return [row["name"] for row in db.execute("SELECT name FROM catalogues ORDER BY key")]


def register_catalogue(db, label):
    key = label.casefold()
    db.execute("INSERT OR IGNORE INTO catalogues (key, name) VALUES (?, ?)", (key, label))
    return db.execute("SELECT name FROM catalogues WHERE key=?", (key,)).fetchone()["name"]


def rename_catalogue(db, previous, name):
    previous_key = previous.casefold()
    next_key = name.casefold()
    if not db.execute("SELECT 1 FROM catalogues WHERE key=?", (previous_key,)).fetchone():
        raise ValueError("That category could not be found.")
    if next_key != previous_key and db.execute("SELECT 1 FROM catalogues WHERE key=?", (next_key,)).fetchone():
        raise ValueError("A category with that name already exists.")
    db.execute("UPDATE catalogues SET key=?, name=? WHERE key=?", (next_key, name, previous_key))
    changed = []
    for row in db.execute("SELECT id, folders FROM outfits WHERE folders <> '[]'").fetchall():
        labels = json.loads(row["folders"])
        if any(label.casefold() == previous_key for label in labels):
            labels = [name if label.casefold() == previous_key else label for label in labels]
            db.execute("UPDATE outfits SET folders=? WHERE id=?", (json.dumps(labels), row["id"]))
            changed.append(row["id"])
    for row in db.execute("SELECT id, changes FROM catalogue_history").fetchall():
        history = json.loads(row["changes"])
        updated = [
            [id_, [name if label.casefold() == previous_key else label for label in added],
             [name if label.casefold() == previous_key else label for label in removed]]
            for id_, added, removed in history
        ]
        if updated != history:
            db.execute("UPDATE catalogue_history SET changes=? WHERE id=?", (json.dumps(updated), row["id"]))
    return changed


def can_undo(db):
    return db.execute("SELECT 1 FROM review_history LIMIT 1").fetchone() is not None


def can_undo_catalogue(db):
    return db.execute("SELECT 1 FROM catalogue_history LIMIT 1").fetchone() is not None


def plain(payload, field, maximum):
    value = payload.get(field, "")
    if not isinstance(value, str) or len(value) > maximum:
        raise ValueError(f"{field.capitalize()} is too long or has an unsupported format.")
    return value.strip()


def outfit_links(raw):
    if not isinstance(raw, list) or any(not isinstance(link, dict) for link in raw):
        raise ValueError("Those links could not be saved.")
    links = []
    for link in raw:
        label = plain(link, "label", 200)
        url = plain(link, "url", 2048)
        photo_id = link.get("photo_id")
        photo = link.get("photo")
        if not (label or url or photo or photo_id):
            continue
        if url:
            parsed = urlsplit(url)
            if parsed.scheme not in ("https", "http") or not parsed.hostname or any(char.isspace() for char in url):
                raise ValueError("Enter a full web link starting with https:// or http://.")
        links.append({"label": label, "url": url, "photo_id": photo_id, "photo": photo})
    return links


def jpeg(payload, maximum):
    photo = base64.b64decode(plain(payload, "photo", maximum), validate=True)
    if not photo.startswith(b"\xff\xd8\xff") or not photo.endswith(b"\xff\xd9"):
        raise ValueError("Choose a readable photo.")
    return photo


def save_links(db, outfit_id, links):
    saved = []
    for link in links:
        photo_id = link["photo_id"]
        if link["photo"]:
            photo_id = db.execute("INSERT INTO piece_photos (outfit_id, photo) VALUES (?, ?)",
                                  (outfit_id, jpeg(link, 2_000_000))).lastrowid
        elif photo_id is not None:
            if type(photo_id) is not int or db.execute("SELECT 1 FROM piece_photos WHERE id=? AND outfit_id=?",
                                                       (photo_id, outfit_id)).fetchone() is None:
                raise ValueError("This piece photo is no longer available. Reopen the outfit and try again.")
        saved.append({"label": link["label"], "url": link["url"], "photo_id": photo_id})
    kept_ids = {link["photo_id"] for link in saved}
    owned = db.execute("SELECT id FROM piece_photos WHERE outfit_id=?", (outfit_id,)).fetchall()
    db.executemany("DELETE FROM piece_photos WHERE id=?", [(row["id"],) for row in owned if row["id"] not in kept_ids])
    db.execute("UPDATE outfits SET links=? WHERE id=?", (json.dumps(saved), outfit_id))


def save_details(db, item, payload):
    name = plain(payload, "name", 200)
    note = plain(payload, "note", 6000)
    piece = plain(payload, "piece", 160) if "piece" in payload else item["piece"] if item else ""
    links = outfit_links(payload["links"]) if "links" in payload else None
    raw_folders = payload.get("folders", [])
    if isinstance(raw_folders, str):
        raw_folders = raw_folders.split(",")
    if not isinstance(raw_folders, list) or any(not isinstance(label, str) or len(label) > 160 for label in raw_folders):
        raise ValueError("One or more categories could not be saved.")
    folders = {}
    for folder in raw_folders:
        label = folder.strip()
        if label:
            folders.setdefault(label.casefold(), register_catalogue(db, label))
    values = (name, note, piece, json.dumps(list(folders.values())))
    if item is None:
        if not (name or note or links or payload.get("photo")):
            raise ValueError("Add something to the outfit idea first.")
        item_id = db.execute(
            "INSERT INTO outfits (name, note, piece, folders, status) VALUES (?, ?, ?, ?, 'keep')", values
        ).lastrowid
    else:
        item_id = item["id"]
        db.execute("UPDATE outfits SET name=?, note=?, piece=?, folders=? WHERE id=?", (*values, item_id))
    if links is not None:
        save_links(db, item_id, links)
    if payload.get("photo"):
        db.execute(
            "UPDATE outfits SET photo=?, photo_version=photo_version+1 WHERE id=?", (jpeg(payload, 8_000_000), item_id)
        )
    elif payload.get("removePhoto") is True:
        db.execute("UPDATE outfits SET photo=NULL, photo_version=0 WHERE id=?", (item_id,))
    return item_id


def change_catalogue_membership(db, payload, action, ids):
    if not isinstance(ids, list) or not ids or any(type(id_) is not int for id_ in ids):
        raise ValueError("Select at least one outfit.")
    source = plain(payload, "from", 160).casefold()
    names = (payload.get("categories") if action == "add" else
             [plain(payload, "destination", 160)] if action == "move" else [])
    if action != "add" and not source:
        raise ValueError("Choose the original category.")
    if not isinstance(names, list) or (action == "add" and not names) or any(not isinstance(name, str) for name in names):
        raise ValueError("Select at least one category.")
    categories_by_key = {name.casefold(): name for name in all_catalogues(db)}
    keys = list(dict.fromkeys(name.strip().casefold() for name in names))
    if any(key not in categories_by_key for key in keys):
        raise ValueError("One of those categories changed. Choose the categories again.")
    changes, history = [], []
    for outfit_id in dict.fromkeys(ids):
        row = db.execute("SELECT folders, status FROM outfits WHERE id=?", (outfit_id,)).fetchone()
        if not row or (not source and row["status"] not in ("keep", "maybe")):
            raise ValueError("One of those outfits is no longer available.")
        folders = json.loads(row["folders"])
        existing = {folder.casefold() for folder in folders}
        if source and source not in existing and action != "remove" and not all(key in existing for key in keys):
            raise ValueError("One of those outfits is no longer in the original category.")
        removed = [label for label in folders if action != "add" and label.casefold() == source and source not in keys]
        added = [categories_by_key[key] for key in keys if key not in existing]
        if added or removed:
            changes.append((json.dumps([label for label in folders if label not in removed] + added), outfit_id))
            history.append([outfit_id, added, removed])
    db.executemany("UPDATE outfits SET folders=? WHERE id=?", changes)
    if history:
        db.execute("INSERT INTO catalogue_history (changes) VALUES (?)", (json.dumps(history),))
    return [outfit_id for _, outfit_id in changes]


def undo_catalogue(db):
    event = db.execute("SELECT id, changes FROM catalogue_history ORDER BY id DESC LIMIT 1").fetchone()
    if event is None:
        return []
    changes = []
    for outfit_id, added, removed in json.loads(event["changes"]):
        row = db.execute("SELECT folders FROM outfits WHERE id=?", (outfit_id,)).fetchone()
        if row is None:
            continue
        added_keys = {name.casefold() for name in added}
        folders = [name for name in json.loads(row["folders"]) if name.casefold() not in added_keys]
        existing = {name.casefold() for name in folders}
        folders.extend(name for name in removed if name.casefold() not in existing)
        changes.append((json.dumps(folders), outfit_id))
    db.executemany("UPDATE outfits SET folders=? WHERE id=?", changes)
    db.execute("DELETE FROM catalogue_history WHERE id=?", (event["id"],))
    return [outfit_id for _, outfit_id in changes]


def review_pins(db, ids, choice, batch_id=None):
    changes = []
    for outfit_id in dict.fromkeys(ids):
        item = db.execute("SELECT pin_id, import_hash, status, queue FROM outfits WHERE id=?", (outfit_id,)).fetchone()
        if item is None or not (item["pin_id"] or item["import_hash"]):
            raise ValueError("Choose outfits from Review.")
        if item["status"] == choice:
            continue
        db.execute("INSERT INTO review_history (outfit_id, previous_status, previous_queue, batch_id) VALUES (?, ?, ?, ?)",
                   (outfit_id, item["status"], item["queue"], batch_id))
        db.execute("UPDATE outfits SET status=?, queue=CASE WHEN ?='keep' THEN queue END WHERE id=?",
                   (choice, choice, outfit_id))
        changes.append(outfit_id)
    return changes


def undo_review(db):
    event = db.execute("SELECT * FROM review_history ORDER BY id DESC LIMIT 1").fetchone()
    if event is None:
        return []
    events = [event] if event["batch_id"] is None else db.execute(
        "SELECT * FROM review_history WHERE batch_id=? ORDER BY id DESC", (event["batch_id"],)
    ).fetchall()
    changes = []
    for entry in events:
        outfit_id = entry["outfit_id"]
        queue = entry["previous_queue"]
        if queue is not None and db.execute("SELECT 1 FROM outfits WHERE queue=? AND id<>?",
                                            (queue, outfit_id)).fetchone():
            queue = db.execute("SELECT COALESCE(MAX(queue),0)+1 FROM outfits").fetchone()[0]
        db.execute("UPDATE outfits SET status=?, queue=? WHERE id=?",
                   (entry["previous_status"], queue, outfit_id))
        db.execute("DELETE FROM review_history WHERE id=?", (entry["id"],))
        changes.append(outfit_id)
    return changes


def mutate(db, payload):
    action = payload.get("action")
    item_id = payload.get("id")
    changes = []
    if action in ("catalogue-new", "catalogue-rename"):
        name = plain(payload, "name", 160)
        if not name:
            raise ValueError("Give the category a name.")
        if action == "catalogue-new":
            if db.execute("SELECT 1 FROM catalogues WHERE key=?", (name.casefold(),)).fetchone():
                raise ValueError("A category with that name already exists.")
            register_catalogue(db, name)
        else:
            changes = rename_catalogue(db, plain(payload, "previous", 160), name)
    elif action in ("catalogue-bulk-add", "catalogue-bulk-move", "catalogue-bulk-remove"):
        changes = change_catalogue_membership(db, payload, action.rsplit("-", 1)[1], payload.get("ids"))
    elif action == "favorite":
        enabled = payload.get("enabled")
        if type(enabled) is not bool:
            raise ValueError("Choose whether to add or remove the star.")
        if enabled:
            name = register_catalogue(db, "Favorites")
            changes = change_catalogue_membership(db, {"categories": [name]}, "add", [item_id])
        else:
            changes = change_catalogue_membership(db, {"from": "Favorites"}, "remove", [item_id])
    elif action == "catalogue-undo":
        changes = undo_catalogue(db)
    elif action == "undo":
        changes = undo_review(db)
    elif action in ("review", "review-bulk") and payload.get("choice") in ("keep", "maybe", "pass"):
        ids = payload.get("ids") if action == "review-bulk" else [item_id]
        if not isinstance(ids, list) or not ids or any(type(id_) is not int for id_ in ids):
            raise ValueError("Select at least one outfit.")
        batch_id = None
        if action == "review-bulk":
            batch_id = db.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM review_history").fetchone()[0]
        changes = review_pins(db, ids, payload["choice"], batch_id)
        if action == "review":
            changes = ids
    elif action == "new":
        changes.append(save_details(db, None, payload))
    else:
        if type(item_id) is not int:
            raise ValueError("Choose an outfit first.")
        item = db.execute(f"SELECT {PUBLIC_FIELDS} FROM outfits WHERE id=?", (item_id,)).fetchone()
        if item is None:
            raise ValueError("That outfit could not be found.")
        if action == "save":
            save_details(db, item, payload)
        elif action in ("catalogue-move", "catalogue-remove"):
            change_catalogue_membership(db, payload, action.rsplit("-", 1)[1], [item_id])
        elif action in WEAR_OUTCOMES:
            if item["status"] != "keep":
                raise ValueError("Keep this outfit before recording how it wore.")
            category = register_catalogue(db, WEAR_OUTCOMES[action])
            folders = [label for label in json.loads(item["folders"])
                       if label.casefold() not in (*WEAR_OUTCOMES, "worn")]
            folders.append(category)
            db.execute("UPDATE outfits SET folders=?, queue=NULL WHERE id=?", (json.dumps(folders), item_id))
        elif action == "queue":
            if item["status"] != "keep":
                raise ValueError("Keep this outfit before adding it to your queue.")
            enabled = payload.get("enabled") is True
            if enabled and item[action] is None:
                db.execute(f"UPDATE outfits SET {action}=(SELECT COALESCE(MAX({action}), 0)+1 FROM outfits) WHERE id=?",
                           (item_id,))
            elif not enabled:
                db.execute(f"UPDATE outfits SET {action}=NULL WHERE id=?", (item_id,))
        elif action in ("earlier", "later") and item["queue"] is not None:
            earlier = action == "earlier"
            operator, order = ("<", "DESC") if earlier else (">", "ASC")
            neighbor = db.execute(
                f"SELECT id, queue FROM outfits WHERE queue {operator} ? ORDER BY queue {order} LIMIT 1", (item["queue"],)
            ).fetchone()
            if neighbor:
                db.execute("UPDATE outfits SET queue=? WHERE id=?", (neighbor["queue"], item_id))
                db.execute("UPDATE outfits SET queue=? WHERE id=?", (item["queue"], neighbor["id"]))
                changes.append(neighbor["id"])
        else:
            raise ValueError("That action is unavailable.")
        changes.append(item_id)
    updated = [
        serialize(db.execute(f"SELECT {PUBLIC_FIELDS} FROM outfits WHERE id=?", (id_,)).fetchone())
        for id_ in changes
    ]
    return {"items": updated, "canUndo": can_undo(db), "canUndoCatalogue": can_undo_catalogue(db),
            "catalogues": all_catalogues(db)}


class AppHandler(BaseHTTPRequestHandler):
    def valid_host(self):
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def reply(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' https://i.pinimg.com blob: data:; "
                         "style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; "
                         "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'")
        self.end_headers()
        self.wfile.write(body)

    def json_reply(self, value, status=HTTPStatus.OK):
        self.reply(status, json.dumps(value, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def do_GET(self):
        if not self.valid_host():
            self.json_reply({"error": "Open Outfit Book at its local address."}, HTTPStatus.FORBIDDEN)
            return
        path = urlsplit(self.path).path
        static = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
                  "/app.js": ("app.js", "text/javascript")}
        if path in static:
            filename, content_type = static[path]
            self.reply(HTTPStatus.OK, (APP / filename).read_bytes(), content_type + "; charset=utf-8")
        elif path == "/api/health":
            self.json_reply({"app": "outfit-book"})
        elif path == "/api/state":
            with connect(self.server.database) as db:
                self.json_reply(state(db))
        elif re.fullmatch(r"/api/(?:photo|piece-photo|styled-preview|review-photo)/\d+", path):
            table = "piece_photos" if path.startswith("/api/piece-photo/") else "outfits"
            column = {"styled-preview": "styled_preview", "review-photo": "review_photo"}.get(path.split("/")[2], "photo")
            with connect(self.server.database) as db:
                item = db.execute(f"SELECT {column} AS photo FROM {table} WHERE id=?",
                                  (int(path.rsplit("/", 1)[1]),)).fetchone()
            if item and item["photo"]:
                self.reply(HTTPStatus.OK, item["photo"], "image/jpeg")
            else:
                self.json_reply({"error": "Photo not found."}, HTTPStatus.NOT_FOUND)
        else:
            self.json_reply({"error": "Page not found."}, HTTPStatus.NOT_FOUND)

    def do_POST(self):
        allowed_origin = f"http://127.0.0.1:{self.server.server_port}"
        if not self.valid_host() or self.headers.get("Origin") != allowed_origin:
            self.json_reply({"error": "This request must come from Outfit Book."}, HTTPStatus.FORBIDDEN)
            return
        if self.path not in ("/api/change", "/api/link-preview", "/api/link-image") or self.headers.get_content_type() != "application/json":
            self.json_reply({"error": "Unsupported request."}, HTTPStatus.BAD_REQUEST)
            return
        try:
            size = int(self.headers.get("Content-Length", 0))
            limit = 12_100_000 if self.path == "/api/change" else 12_000
            if not 0 < size <= limit:
                raise ValueError("This upload is too large or empty.")
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                raise ValueError("Unsupported request.")
            if self.path == "/api/link-preview":
                self.json_reply({"images": link_photos.candidates(plain(payload, "url", 4096))})
                return
            if self.path == "/api/link-image":
                _, mime, data = link_photos.fetch(plain(payload, "url", 4096))
                self.reply(HTTPStatus.OK, data, mime)
                return
            with connect(self.server.database) as db:
                db.execute("BEGIN IMMEDIATE")
                result = mutate(db, payload)
            self.json_reply(result)
        except (ValueError, TypeError) as error:
            self.json_reply({"error": str(error)}, HTTPStatus.BAD_REQUEST)
        except sqlite3.Error:
            self.json_reply({"error": "Couldn’t save. Try again."}, HTTPStatus.INTERNAL_SERVER_ERROR)
        except (OSError, http.client.HTTPException):
            self.json_reply({"error": "Couldn’t reach that image. Try adding a screenshot."}, HTTPStatus.BAD_GATEWAY)

    def log_message(self, *_):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export", type=Path, default=DEFAULT_EXPORT)
    parser.add_argument("--board-id", help="Pinterest board ID to import from the export")
    parser.add_argument("--data", type=Path, default=APP / "Library" / "outfits.sqlite3")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--open", action="store_true", help="open the local app in a browser")
    parser.add_argument("--import-photos", type=Path, help="add a local image folder to Review")
    args = parser.parse_args()
    os.umask(0o077)
    board_file = args.data.with_name("pinterest-board-id")
    board_id = args.board_id
    if board_id is None and board_file.is_file():
        board_id = board_file.read_text(encoding="utf-8").strip()
    if board_id and not re.fullmatch(r"[0-9]+", board_id):
        parser.error("the Pinterest board ID must contain only digits")
    initialize(args.data, args.export, board_id)
    if args.import_photos:
        import_photos(args.data, args.import_photos)
        return
    with ThreadingHTTPServer(("127.0.0.1", args.port), AppHandler) as server:
        server.database = args.data
        url = f"http://127.0.0.1:{server.server_port}/"
        print(f"Outfit Book • {url}\nLibrary • {args.data}", flush=True)
        if args.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
