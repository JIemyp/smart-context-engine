#!/usr/bin/env python3
"""
SCE database cleanup: TTL for session_turn records, deduplication.
Protected sources (file, memory, workspace, knowledge_base) are never deleted.

Configuration via environment variables:
  SCE_DB_PATH   Path to SQLite database
  SCE_TTL_DAYS  Days to keep session_turn records (default: 30)
"""
import sqlite3
import os
from datetime import datetime, timedelta

_home = os.path.expanduser("~")
_default_db = os.path.join(_home, ".smart-context-engine", "sce.db")

DB_PATH = os.environ.get("SCE_DB_PATH", _default_db)
TTL_DAYS = int(os.environ.get("SCE_TTL_DAYS", "30"))
PROTECTED_SOURCES = {'file', 'memory', 'workspace', 'knowledge_base'}
SAFETY_DAYS = 7  # Never delete records newer than this


def cleanup_duplicates():
    """Remove duplicate session_turn entries, keeping the newest (MAX id)."""
    conn = sqlite3.connect(DB_PATH)

    before = conn.execute(
        "SELECT COUNT(*) FROM embeddings WHERE source='session_turn'"
    ).fetchone()[0]

    conn.execute("""
        DELETE FROM embeddings
        WHERE id NOT IN (
            SELECT MAX(id) FROM embeddings
            WHERE source = 'session_turn'
            GROUP BY text
        ) AND source = 'session_turn'
    """)
    conn.commit()

    after = conn.execute(
        "SELECT COUNT(*) FROM embeddings WHERE source='session_turn'"
    ).fetchone()[0]

    removed = before - after
    print(f"Dedup cleanup: removed {removed} duplicates. Before: {before}, After: {after}")
    conn.close()
    return removed


def cleanup_old_session_turns():
    """Delete session_turn records older than TTL_DAYS."""
    conn = sqlite3.connect(DB_PATH)

    cutoff = (datetime.now() - timedelta(days=TTL_DAYS)).isoformat()
    safety = (datetime.now() - timedelta(days=SAFETY_DAYS)).isoformat()

    before = conn.execute(
        "SELECT COUNT(*) FROM embeddings WHERE source='session_turn'"
    ).fetchone()[0]

    conn.execute("""
        DELETE FROM embeddings
        WHERE source = 'session_turn'
        AND timestamp < ?
        AND timestamp < ?
    """, (cutoff, safety))
    conn.commit()

    after = conn.execute(
        "SELECT COUNT(*) FROM embeddings WHERE source='session_turn'"
    ).fetchone()[0]

    removed = before - after
    print(f"TTL cleanup: removed {removed} old session_turns (cutoff: {cutoff[:10]}, ttl={TTL_DAYS} days)")
    conn.close()
    return removed


def show_stats():
    """Show database statistics."""
    conn = sqlite3.connect(DB_PATH)

    total = conn.execute("SELECT COUNT(*) FROM embeddings").fetchone()[0]

    # Get counts by source
    rows = conn.execute(
        "SELECT source, COUNT(*) FROM embeddings GROUP BY source ORDER BY COUNT(*) DESC"
    ).fetchall()

    print(f"\n📊 SCE database stats ({DB_PATH}):")
    print(f"  Total records: {total}")
    for source, count in rows:
        protected = "🔒" if source in PROTECTED_SOURCES else "🔄"
        print(f"  {protected} {source}: {count}")

    conn.close()


def cleanup():
    """Run full cleanup: dedup + TTL."""
    print("🧹 Starting SCE database cleanup...")
    deduped = cleanup_duplicates()
    ttl_removed = cleanup_old_session_turns()
    show_stats()
    print(f"\n✅ Done. Removed {deduped} duplicates + {ttl_removed} expired records.")


if __name__ == '__main__':
    cleanup()
