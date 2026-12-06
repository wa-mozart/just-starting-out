# Off the Page

A local outfit library for reviewing Pinterest pins and photos, keeping notes, and organizing outfits in Gallery, Queue, Catalogue, and Daydream.

## Run locally

With Python 3 installed, run:

```sh
python3 app.py --open
```

The app runs at http://127.0.0.1:8765. On macOS you can also run `zsh "Start Outfit Book.command"`.

## Add outfits

- **Pinterest export.** Run `python3 app.py --export /path/to/pinterest --board-id YOUR_BOARD_ID --open`. Use the numeric board ID from your Pinterest export. To reuse it on future launches, put it on its own line in `Library/pinterest-board-id`.
- **Photo folder.** On macOS, install Pillow with `python3 -m pip install Pillow`, then run `python3 app.py --import-photos /path/to/photos`. Imported photos appear in Review.

The app saves progress, notes, and user images in `Library/outfits.sqlite3`. Git ignores the entire `Library` directory.
