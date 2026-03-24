#!/usr/bin/env python3
"""
Index a specific file into the SCE embeddings database.
Usage: python3 index_file.py <file_path> [--source <source_type>] [--force]

Configuration via environment variables:
  SCE_DB_PATH        Path to SQLite database
  SCE_EMBEDDINGS_DIR Directory containing embed.py
"""
import os
import sys
import argparse

# Add the embeddings directory to path
_this_dir = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _this_dir)

from reindex import index_file, load_state, save_state


def main():
    parser = argparse.ArgumentParser(description='Index a specific file into the SCE embeddings database')
    parser.add_argument('file_path', help='Path to file to index')
    parser.add_argument('--source', default='file', help='Source type (default: file)')
    parser.add_argument('--force', action='store_true', help='Force re-index even if file unchanged')

    args = parser.parse_args()

    if not os.path.exists(args.file_path):
        print(f"Error: File not found: {args.file_path}")
        sys.exit(1)

    if not args.file_path.endswith('.md') and not args.file_path.endswith('.txt'):
        print(f"Warning: Only .md and .txt files are officially supported")

    print(f"Indexing {args.file_path} with source={args.source}")
    state = load_state()
    if args.force:
        # Remove hash so file is treated as new
        state.pop(args.file_path, None)

    chunks, was_updated = index_file(args.file_path, state)
    save_state(state)

    if was_updated:
        print(f"✅ Successfully indexed {chunks} chunks from {args.file_path}")
    elif chunks == 0 and not was_updated:
        print(f"⏭️  File unchanged, skipped (use --force to re-index)")
    else:
        print(f"⚠️  No chunks indexed from {args.file_path}")


if __name__ == "__main__":
    main()
