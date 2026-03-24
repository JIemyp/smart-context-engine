#!/usr/bin/env python3
"""
Re-index workspace files into the SCE embeddings database.
Supports incremental updates: only re-indexes files that changed since last run.

Configuration via environment variables:
  SCE_DB_PATH        Path to SQLite database
  SCE_EMBEDDINGS_DIR Directory containing embed.py
  SCE_DIRS           Colon-separated list of directories to index
                     (default: current working directory)

Usage:
  python3 reindex.py                  # incremental update
  python3 reindex.py --force          # re-index all files
  SCE_DIRS=/path/to/docs python3 reindex.py
"""
import os
import sys
import json
import hashlib
import sqlite3

# Allow running directly or importing
_this_dir = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _this_dir)

from embed import store_embedding, DB_PATH

# Directories to index — configure via SCE_DIRS env var (colon-separated)
_default_dirs = os.environ.get("SCE_DIRS", os.getcwd())
dirs_to_index = [d.strip() for d in _default_dirs.split(":") if d.strip()]

# File extensions to process
EXTENSIONS = {'.md', '.txt'}

# Directories to skip
SKIP_DIRS = {'node_modules', '.git', '.next', 'venv', '__pycache__', 'dist', 'build', 'embeddings'}

# State file for tracking indexed file hashes
_home = os.path.expanduser("~")
_default_state = os.path.join(_home, ".smart-context-engine", ".reindex_state.json")
STATE_FILE = os.environ.get("SCE_STATE_FILE", _default_state)


def load_state():
    """Load previous indexing state (file_path -> content_hash)"""
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, 'r') as f:
                return json.load(f)
        except Exception:
            pass
    return {}


def save_state(state):
    """Save current indexing state"""
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    with open(STATE_FILE, 'w') as f:
        json.dump(state, f, indent=2)


def file_hash(filepath):
    """Compute SHA-256 hash of file content"""
    h = hashlib.sha256()
    with open(filepath, 'rb') as f:
        h.update(f.read())
    return h.hexdigest()


def delete_file_chunks(filepath):
    """Delete all existing chunks for a file from the database"""
    try:
        conn = sqlite3.connect(DB_PATH)
        cursor = conn.cursor()
        # Match by file_path in metadata JSON
        cursor.execute("""
            DELETE FROM embeddings
            WHERE source = 'file'
            AND metadata LIKE ?
        """, (f'%"file_path": "{filepath}"%',))
        deleted = cursor.rowcount
        conn.commit()
        conn.close()
        return deleted
    except Exception as e:
        print(f"Error deleting chunks for {filepath}: {e}")
        return 0


def index_file(filepath, state):
    """Index a single file, splitting into chunks if large.
    Returns (chunks_added, was_updated) tuple.
    Skips files that haven't changed since last index.
    """
    try:
        with open(filepath, 'r', encoding='utf-8', errors='ignore') as f:
            content = f.read()

        if len(content) < 50:
            return 0, False  # Skip very short files

        # Check if file changed since last index
        current_hash = file_hash(filepath)
        previous_hash = state.get(filepath)

        if current_hash == previous_hash:
            return 0, False  # File unchanged, skip

        # File is new or changed — delete old chunks first
        if previous_hash is not None:
            deleted = delete_file_chunks(filepath)
            print(f"  ♻️  Removed {deleted} old chunks for {filepath}")

        # Split into chunks of ~2000 chars for better embedding
        chunks = []
        if len(content) > 2000:
            # Split by paragraphs first, then by length
            paragraphs = content.split('\n\n')
            current_chunk = ""

            for para in paragraphs:
                if len(current_chunk) + len(para) < 2000:
                    current_chunk += para + "\n\n"
                else:
                    if current_chunk:
                        chunks.append(current_chunk.strip())
                    current_chunk = para + "\n\n"

            if current_chunk:
                chunks.append(current_chunk.strip())
        else:
            chunks = [content]

        count = 0
        for i, chunk in enumerate(chunks):
            if len(chunk.strip()) < 50:
                continue

            meta = {
                "file_path": filepath,
                "chunk": i,
                "total_chunks": len(chunks)
            }

            if store_embedding(chunk, metadata=meta, source='file', session_key=''):
                count += 1

        # Update state with new hash
        state[filepath] = current_hash

        return count, True

    except Exception as e:
        print(f"Error indexing {filepath}: {e}")
        return 0, False


def main():
    """Main indexing function with incremental updates"""
    total_chunks = 0
    total_files = 0
    updated_files = 0
    skipped_files = 0

    # Load previous state
    state = load_state()
    force = '--force' in sys.argv

    if force:
        print("🔄 Force mode: re-indexing all files regardless of changes")
        state = {}

    for base_dir in dirs_to_index:
        if not os.path.exists(base_dir):
            print(f"Directory not found: {base_dir}")
            continue

        print(f"📁 Indexing: {base_dir}")
        # Walk through directory recursively
        for root, dirs, files in os.walk(base_dir):
            # Skip unwanted directories
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]

            for fname in files:
                if any(fname.endswith(ext) for ext in EXTENSIONS):
                    filepath = os.path.join(root, fname)
                    chunks, was_updated = index_file(filepath, state)
                    if was_updated:
                        total_chunks += chunks
                        updated_files += 1
                        print(f"  ✅ {filepath}: {chunks} chunks")
                    else:
                        skipped_files += 1
                    total_files += 1

    # Clean up state: remove entries for files that no longer exist
    removed_files = []
    for filepath in list(state.keys()):
        if not os.path.exists(filepath):
            deleted = delete_file_chunks(filepath)
            if deleted > 0:
                print(f"🗑️  Removed {deleted} orphan chunks for deleted file: {filepath}")
            del state[filepath]
            removed_files.append(filepath)

    # Save updated state
    save_state(state)

    print(f"\n✅ Indexing complete!")
    print(f"📁 Total files scanned: {total_files}")
    print(f"🔄 Updated/new: {updated_files}")
    print(f"⏭️  Unchanged (skipped): {skipped_files}")
    print(f"🗑️  Deleted files cleaned: {len(removed_files)}")
    print(f"📦 New chunks added: {total_chunks}")

    # Show database stats
    conn = sqlite3.connect(DB_PATH)
    total_db = conn.execute('SELECT COUNT(*) FROM embeddings').fetchone()[0]
    files_db = conn.execute("SELECT COUNT(*) FROM embeddings WHERE source='file'").fetchone()[0]
    conn.close()

    print(f"🗄️  Total DB records: {total_db}")
    print(f"📄 File records: {files_db}")


if __name__ == "__main__":
    main()
