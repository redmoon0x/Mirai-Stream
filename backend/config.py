"""
TeleDrive Python Backend Configuration
"""
import os
from pathlib import Path

# API Configuration - hardcoded as per user preference
API_ID = REDACTED_API_ID
API_HASH = "REDACTED_API_HASH"

# Server Configuration
HOST = "127.0.0.1"
PORT = 8765

# Session Configuration
SESSION_DIR = Path(os.environ.get("TELEDRIVE_SESSION_DIR", Path.home() / ".teledrive"))
SESSION_DIR.mkdir(parents=True, exist_ok=True)
SESSION_NAME = "teledrive"

# Streaming Configuration
CHUNK_SIZE = 1024 * 1024  # 1MB chunks for streaming
MAX_CONCURRENT_STREAMS = 5  # Limit concurrent streams
STREAM_TIMEOUT = 300  # 5 minutes timeout for idle streams

# Rate Limiting
RATE_LIMIT_REQUESTS = 30  # Max requests per window
RATE_LIMIT_WINDOW = 60  # Window in seconds

# Retry Configuration
MAX_RETRIES = 3
RETRY_DELAY = 1.0  # Base delay in seconds (exponential backoff)
