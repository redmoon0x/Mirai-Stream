"""
TeleDrive Backend - FastAPI Server
Zero-disk streaming from Telegram Saved Messages
"""
import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Optional
import time

from fastapi import FastAPI, HTTPException, Request, Query
from fastapi.responses import StreamingResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from config import HOST, PORT, CHUNK_SIZE, RATE_LIMIT_REQUESTS, RATE_LIMIT_WINDOW
from telegram_client import get_telegram_client, AuthState

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)

# Telegram client - initialized lazily
telegram_client = None


# =============================================================================
# Rate Limiting
# =============================================================================

class RateLimiter:
    """Simple in-memory rate limiter"""
    
    def __init__(self, max_requests: int, window_seconds: int):
        self.max_requests = max_requests
        self.window = window_seconds
        self.requests: list[float] = []
    
    def is_allowed(self) -> bool:
        now = time.time()
        # Remove old requests
        self.requests = [r for r in self.requests if now - r < self.window]
        
        if len(self.requests) >= self.max_requests:
            return False
        
        self.requests.append(now)
        return True
    
    def get_retry_after(self) -> int:
        if not self.requests:
            return 0
        return int(self.window - (time.time() - self.requests[0])) + 1


# More generous rate limits for polling (100 requests per minute)
rate_limiter = RateLimiter(100, 60)


# =============================================================================
# Pydantic Models
# =============================================================================

class PhoneRequest(BaseModel):
    phone: str

class CodeRequest(BaseModel):
    code: str

class PasswordRequest(BaseModel):
    password: str

class ApiResponse(BaseModel):
    success: bool
    data: Optional[dict] = None
    error: Optional[str] = None


# =============================================================================
# Lifespan Events
# =============================================================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup and shutdown events"""
    global telegram_client
    
    # Startup
    logger.info("Starting TeleDrive backend...")
    try:
        telegram_client = get_telegram_client()
        await telegram_client.initialize()
        logger.info("Telegram client initialized")
    except Exception as e:
        logger.error(f"Failed to initialize Telegram client: {e}")
    
    yield
    
    # Shutdown
    logger.info("Shutting down TeleDrive backend...")
    if telegram_client:
        await telegram_client.cleanup()
    logger.info("Cleanup complete")


# =============================================================================
# FastAPI App
# =============================================================================

app = FastAPI(
    title="TeleDrive",
    description="Zero-disk Telegram media streaming",
    version="1.0.0",
    lifespan=lifespan
)

# CORS - allow Tauri app
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Tauri uses tauri:// protocol
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# =============================================================================
# Middleware
# =============================================================================

@app.middleware("http")
async def rate_limit_middleware(request: Request, call_next):
    """Apply rate limiting to non-streaming endpoints"""
    # Skip rate limiting for streaming and health checks
    if request.url.path.startswith("/stream") or request.url.path == "/health":
        return await call_next(request)
    
    # Skip rate limiting for auth state polling
    if request.url.path == "/auth/state":
        return await call_next(request)
    
    if not rate_limiter.is_allowed():
        retry_after = rate_limiter.get_retry_after()
        # Include CORS headers in 429 response
        return JSONResponse(
            status_code=429,
            content={"success": False, "error": f"Rate limited. Retry after {retry_after}s"},
            headers={
                "Retry-After": str(retry_after),
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
                "Access-Control-Allow-Headers": "*",
            }
        )
    
    return await call_next(request)


# =============================================================================
# Health Check
# =============================================================================

@app.get("/health")
async def health_check():
    """Health check endpoint"""
    return {"status": "ok", "message": "TeleDrive backend is running"}


# =============================================================================
# Authentication Endpoints
# =============================================================================

@app.get("/auth/state")
async def get_auth_state():
    """Get current authentication state"""
    state = await telegram_client.get_auth_state()
    return {"success": True, "data": state}


@app.post("/auth/phone")
async def submit_phone(request: PhoneRequest):
    """Submit phone number for authentication"""
    phone = request.phone.strip()
    if not phone.startswith("+"):
        phone = "+" + phone
    
    logger.info(f"Phone number submitted: {phone}")
    result = await telegram_client.send_phone_number(phone)
    
    if result.get("success"):
        return {"success": True, "data": None}
    else:
        return {"success": False, "error": result.get("error", "Unknown error")}


@app.post("/auth/code")
async def submit_code(request: CodeRequest):
    """Submit verification code"""
    result = await telegram_client.send_auth_code(request.code.strip())
    
    if result.get("success"):
        if result.get("needs_password"):
            return {
                "success": True,
                "data": {
                    "needs_password": True,
                    "hint": result.get("hint", "")
                }
            }
        return {"success": True, "data": None}
    else:
        return {"success": False, "error": result.get("error", "Unknown error")}


@app.post("/auth/password")
async def submit_password(request: PasswordRequest):
    """Submit 2FA password"""
    result = await telegram_client.send_password(request.password)
    
    if result.get("success"):
        return {"success": True, "data": None}
    else:
        return {"success": False, "error": result.get("error", "Unknown error")}


@app.post("/auth/logout")
@app.get("/user/me")
async def get_current_user():
    """Get current user info"""
    if telegram_client.auth_state != AuthState.READY:
        return {"success": False, "error": "Not authenticated"}
    
    user_info = await telegram_client.get_user_info()
    if not user_info:
        return {"success": False, "error": "Failed to get user info"}
        
    return {"success": True, "data": user_info}


@app.get("/user/photo")
async def get_user_photo():
    """Get user profile photo"""
    if telegram_client.auth_state != AuthState.READY:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    photo_bytes = await telegram_client.get_profile_photo()
    
    if not photo_bytes:
        raise HTTPException(status_code=404, detail="Photo not found")
        
    # Return image with caching
    from fastapi.responses import Response
    return Response(
        content=photo_bytes,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Access-Control-Allow-Origin": "*",
        }
    )


@app.post("/auth/logout")
async def logout():
    """Logout and clear session"""
    result = await telegram_client.logout()
    
    if result.get("success"):
        return {"success": True, "data": None}
    else:
        return {"success": False, "error": result.get("error", "Unknown error")}


# =============================================================================
# Media Endpoints
# =============================================================================

@app.get("/media/list")
async def list_media_files(
    offset_id: int = Query(0, description="Message ID to start from"),
    limit: int = Query(50, ge=1, le=100, description="Number of files to fetch")
):
    """List media files from Saved Messages"""
    if telegram_client.auth_state != AuthState.READY:
        return {"success": False, "error": "Not authenticated"}
    
    files = await telegram_client.get_media_files(offset_id, limit)
    return {"success": True, "data": files}


@app.get("/media/search")
async def search_media_files(
    query: str = Query(..., min_length=1, description="Search query"),
    limit: int = Query(50, ge=1, le=100, description="Max results")
):
    """Search media files by name"""
    if telegram_client.auth_state != AuthState.READY:
        return {"success": False, "error": "Not authenticated"}
    
    files = await telegram_client.search_media_files(query, limit)
    return {"success": True, "data": files}


@app.get("/media/info/{message_id}")
async def get_media_info(message_id: int):
    """Get file info for a message"""
    if telegram_client.auth_state != AuthState.READY:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    file_size = await telegram_client.get_file_size(message_id)
    
    if file_size is None:
        raise HTTPException(status_code=404, detail="File not found")
    
    return {"success": True, "data": {"file_size": file_size}}


@app.get("/thumb/{message_id}")
async def get_thumbnail(message_id: int):
    """Get video thumbnail image"""
    if telegram_client.auth_state != AuthState.READY:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    thumb_bytes = await telegram_client.get_thumbnail(message_id)
    
    if thumb_bytes is None:
        raise HTTPException(status_code=404, detail="Thumbnail not found")
    
    # Return image with caching headers
    from fastapi.responses import Response
    return Response(
        content=thumb_bytes,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "public, max-age=86400",  # Cache for 24 hours
            "Access-Control-Allow-Origin": "*",
        }
    )



# =============================================================================
# Streaming Endpoint
# =============================================================================

def parse_range_header(range_header: Optional[str], file_size: int) -> tuple[int, int]:
    """Parse Range header and return (start, end) bytes"""
    if not range_header:
        return 0, file_size - 1
    
    try:
        # Format: bytes=start-end or bytes=start-
        range_str = range_header.replace("bytes=", "")
        parts = range_str.split("-")
        
        start = int(parts[0]) if parts[0] else 0
        end = int(parts[1]) if parts[1] else file_size - 1
        
        # Clamp to valid range
        start = max(0, start)
        end = min(end, file_size - 1)
        
        return start, end
    except:
        return 0, file_size - 1


@app.get("/stream/{message_id}")
async def stream_file(message_id: int, request: Request):
    """
    Stream a file directly from Telegram
    
    ZERO DISK USAGE - bytes flow directly from Telegram to player
    Supports HTTP Range requests for seeking
    """
    if telegram_client.auth_state != AuthState.READY:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    # Get file size
    file_size = await telegram_client.get_file_size(message_id)
    if file_size is None:
        raise HTTPException(status_code=404, detail="File not found")
    
    # Parse Range header
    range_header = request.headers.get("range")
    start, end = parse_range_header(range_header, file_size)
    content_length = end - start + 1
    
    logger.info(f"Streaming message {message_id}: bytes {start}-{end}/{file_size}")
    
    # Create async generator for streaming
    async def generate():
        try:
            async for chunk in telegram_client.stream_file(
                message_id,
                offset=start,
                limit=content_length
            ):
                yield chunk
        except asyncio.CancelledError:
            # Client disconnected (e.g., user seeked)
            logger.info(f"Stream {message_id} cancelled by client")
            telegram_client.cancel_stream(message_id)
        except Exception as e:
            logger.error(f"Stream error: {e}")
    
    # Determine response status
    if range_header:
        status_code = 206  # Partial Content
        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(content_length),
            "Content-Type": "video/mp4",  # Default, should detect from media
        }
    else:
        status_code = 200
        headers = {
            "Accept-Ranges": "bytes",
            "Content-Length": str(file_size),
            "Content-Type": "video/mp4",
        }
    
    return StreamingResponse(
        generate(),
        status_code=status_code,
        headers=headers,
        media_type="video/mp4"
    )


@app.delete("/stream/{message_id}")
async def cancel_stream(message_id: int):
    """Cancel an active stream (for seeking)"""
    telegram_client.cancel_stream(message_id)
    return {"success": True}


# =============================================================================
# Main Entry Point
# =============================================================================

if __name__ == "__main__":
    import uvicorn
    
    logger.info(f"Starting server on {HOST}:{PORT}")
    uvicorn.run(
        "main:app",
        host=HOST,
        port=PORT,
        reload=False,
        log_level="info"
    )
