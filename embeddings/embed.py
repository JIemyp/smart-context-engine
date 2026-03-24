#!/usr/bin/env python3
"""
Embedding system for Smart Context Engine using sentence-transformers.
Default model: all-MiniLM-L6-v2 (English).
Set SCE_MODEL env var to use a different sentence-transformers model.

Configuration via environment variables:
  SCE_DB_PATH        Path to SQLite database (default: ~/.smart-context-engine/sce.db)
  SCE_EMBEDDINGS_DIR Directory containing embed.py and venv (default: ~/.smart-context-engine/embeddings)
  SCE_MODEL          Sentence-transformers model name (default: sentence-transformers/all-MiniLM-L6-v2)
"""
import sqlite3
import json
import sys
import os
import numpy as np
from sentence_transformers import SentenceTransformer
from sklearn.metrics.pairwise import cosine_similarity

# Configuration from environment variables
_home = os.path.expanduser("~")
_default_db = os.path.join(_home, ".smart-context-engine", "sce.db")
_default_model = "sentence-transformers/all-MiniLM-L6-v2"

DB_PATH = os.environ.get("SCE_DB_PATH", _default_db)
MODEL_NAME = os.environ.get("SCE_MODEL", _default_model)

# Initialize the model globally
try:
    model = SentenceTransformer(MODEL_NAME)
except Exception as e:
    print(f"Failed to load model '{MODEL_NAME}': {e}", file=sys.stderr)
    model = None


def init_db(db_path=None):
    """Initialize the embeddings database with proper schema"""
    path = db_path or DB_PATH
    # Ensure directory exists
    os.makedirs(os.path.dirname(path), exist_ok=True)

    conn = sqlite3.connect(path)
    cursor = conn.cursor()

    # Create embeddings table
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS embeddings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            text TEXT NOT NULL,
            embedding BLOB,
            metadata TEXT DEFAULT '{}',
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            source TEXT,
            session_key TEXT
        )
    """)

    # Create indexes for efficient queries
    cursor.execute("""
        CREATE INDEX IF NOT EXISTS idx_embeddings_source
        ON embeddings(source)
    """)
    cursor.execute("""
        CREATE INDEX IF NOT EXISTS idx_embeddings_text_source
        ON embeddings(text, source)
    """)

    conn.commit()
    conn.close()


def store_embedding(text, metadata=None, source=None, session_key=None, db_path=None):
    """Store text with embedding, checking for duplicates if session_turn"""
    if not model:
        print("Model not loaded, cannot create embedding", file=sys.stderr)
        return False

    if not text or len(text.strip()) < 10:
        return False

    path = db_path or DB_PATH

    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        conn = sqlite3.connect(path)
        cursor = conn.cursor()
        init_db(path)

        # Dedup check for session_turn
        if source == 'session_turn':
            existing = cursor.execute(
                "SELECT id FROM embeddings WHERE text = ? AND source = 'session_turn' LIMIT 1",
                (text,)
            ).fetchone()
            if existing:
                conn.close()
                return False  # skip duplicate

        # Generate embedding
        embedding = model.encode(text)
        embedding_blob = embedding.tobytes()

        # Store in database
        cursor.execute("""
            INSERT INTO embeddings (text, metadata, source, session_key, embedding)
            VALUES (?, ?, ?, ?, ?)
        """, (
            text,
            json.dumps(metadata) if metadata else '{}',
            source,
            session_key,
            embedding_blob
        ))

        conn.commit()
        conn.close()
        return True

    except Exception as e:
        print(f"Error storing embedding: {e}", file=sys.stderr)
        return False


def search(query, limit=5, source_filter=None, db_path=None):
    """Search for similar text using cosine similarity"""
    if not model:
        return [{
            'text': f'Model not loaded - cannot search for: "{query}"',
            'metadata': '{}',
            'source': 'error',
            'similarity': 0.0
        }]

    path = db_path or DB_PATH

    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        conn = sqlite3.connect(path)
        cursor = conn.cursor()
        init_db(path)

        # Get query embedding
        query_embedding = model.encode(query)

        # Get all embeddings from database
        if source_filter:
            cursor.execute("""
                SELECT text, metadata, source, session_key, timestamp, embedding
                FROM embeddings
                WHERE source = ?
            """, (source_filter,))
        else:
            cursor.execute("""
                SELECT text, metadata, source, session_key, timestamp, embedding
                FROM embeddings
            """)

        results = []
        for row in cursor.fetchall():
            try:
                # Convert blob back to numpy array
                stored_embedding = np.frombuffer(row[5], dtype=np.float32)

                # Calculate cosine similarity
                similarity = cosine_similarity([query_embedding], [stored_embedding])[0][0]

                results.append({
                    'text': row[0],
                    'metadata': row[1],
                    'source': row[2],
                    'session_key': row[3],
                    'timestamp': row[4],
                    'similarity': float(similarity)
                })
            except Exception as e:
                print(f"Error processing embedding: {e}", file=sys.stderr)
                continue

        # Sort by similarity and return top results
        results.sort(key=lambda x: x['similarity'], reverse=True)

        conn.close()
        return results[:limit]

    except Exception as e:
        return [{
            'text': f'Search error: {str(e)}',
            'metadata': '{}',
            'source': 'error',
            'similarity': 0.0
        }]


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python3 embed.py <query> [limit] [source_filter]")
        sys.exit(1)

    query = sys.argv[1]
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else 5
    source_filter = sys.argv[3] if len(sys.argv) > 3 else None

    results = search(query, limit, source_filter)
    print(json.dumps(results, default=str, indent=2))
