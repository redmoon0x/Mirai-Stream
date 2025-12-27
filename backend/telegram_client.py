"""
Telegram Client Wrapper using Pyrogram
Handles authentication, media listing, and zero-disk streaming
"""
import asyncio
import logging
import sys
from typing import Optional, AsyncGenerator, Dict, Any, List
from datetime import datetime, timedelta
from pathlib import Path
import time

# Fix for Python 3.10+ - set event loop before importing Pyrogram
if sys.platform == 'win32':
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

# Ensure there's an event loop for Pyrogram import
try:
    asyncio.get_event_loop()
except RuntimeError:
    asyncio.set_event_loop(asyncio.new_event_loop())

from pyrogram import Client
from pyrogram.types import Message, User
from pyrogram.errors import (
    FloodWait, 
    PhoneNumberInvalid, 
    PhoneCodeInvalid,
    PhoneCodeExpired,
    PasswordHashInvalid,
    SessionPasswordNeeded,
    AuthKeyUnregistered,
    UserDeactivated,
    RPCError,
)

from config import (
    API_ID, API_HASH, SESSION_DIR, SESSION_NAME,
    CHUNK_SIZE, MAX_RETRIES, RETRY_DELAY
)

logger = logging.getLogger(__name__)


class AuthState:
    """Authentication state tracking"""
    INITIAL = "Initial"
    WAIT_PHONE = "WaitPhoneNumber"
    WAIT_CODE = "WaitCode"
    WAIT_PASSWORD = "WaitPassword"
    READY = "Ready"
    LOGGED_OUT = "LoggedOut"


class TelegramClient:
    """
    Pyrogram-based Telegram client with:
    - Full authentication flow
    - Zero-disk media streaming
    - Automatic retry with exponential backoff
    - FloodWait handling
    """
    
    def __init__(self):
        self.client: Optional[Client] = None
        self.auth_state = AuthState.INITIAL
        self.password_hint: Optional[str] = None
        self.phone_code_hash: Optional[str] = None
        self.phone_number: Optional[str] = None  # Store phone for sign_in
        self._me: Optional[User] = None
        self._saved_messages_peer = None
        self._active_streams: Dict[int, asyncio.Task] = {}
        self._rate_limit_until: float = 0
        
    async def initialize(self) -> None:
        """Initialize the Pyrogram client"""
        logger.info("Initializing Pyrogram client...")
        
        # Ensure session directory exists
        SESSION_DIR.mkdir(parents=True, exist_ok=True)
        
        session_path = SESSION_DIR / SESSION_NAME
        session_file = SESSION_DIR / f"{SESSION_NAME}.session"
        
        logger.info(f"Session path: {session_path}")
        logger.info(f"Session file exists: {session_file.exists()}")
        
        self.client = Client(
            name=str(session_path),
            api_id=API_ID,
            api_hash=API_HASH,
            workdir=str(SESSION_DIR),
            no_updates=True,  # We don't need updates for streaming
        )
        
        try:
            # Check if session file exists
            if session_file.exists():
                # Try to start with existing session
                logger.info("Found existing session, attempting to use it...")
                await self.client.start()
                self._me = await self.client.get_me()
                self.auth_state = AuthState.READY
                logger.info(f"Logged in as {self._me.first_name} ({self._me.id})")
            else:
                # No session, need fresh auth
                logger.info("No session found, starting fresh authentication...")
                await self.client.connect()
                self.auth_state = AuthState.WAIT_PHONE
                
        except AuthKeyUnregistered:
            # Session expired or invalid
            logger.info("Session expired, need to re-authenticate")
            self.auth_state = AuthState.WAIT_PHONE
            try:
                await self.client.connect()
            except:
                pass
        except UserDeactivated:
            logger.error("User account has been deactivated")
            self.auth_state = AuthState.LOGGED_OUT
            raise
        except Exception as e:
            # Fresh start needed
            logger.info(f"Session error, starting fresh: {e}")
            self.auth_state = AuthState.WAIT_PHONE
            try:
                await self.client.connect()
            except Exception as connect_error:
                logger.warning(f"Connect warning: {connect_error}")


    async def send_phone_number(self, phone: str) -> Dict[str, Any]:
        """Send phone number to start authentication"""
        try:
            # Handle rate limiting
            await self._check_rate_limit()
            
            # Store phone number for sign_in
            self.phone_number = phone
            
            sent_code = await self._retry_with_backoff(
                self.client.send_code,
                phone
            )
            self.phone_code_hash = sent_code.phone_code_hash
            self.auth_state = AuthState.WAIT_CODE
            
            logger.info("Phone code sent successfully")
            return {"success": True}
            
        except PhoneNumberInvalid:
            return {"success": False, "error": "Invalid phone number format"}
        except FloodWait as e:
            self._set_rate_limit(e.value)
            return {"success": False, "error": f"Too many attempts. Wait {e.value} seconds"}
        except Exception as e:
            logger.error(f"Failed to send phone: {e}")
            return {"success": False, "error": str(e)}

    async def send_auth_code(self, code: str) -> Dict[str, Any]:
        """Submit verification code"""
        try:
            await self._check_rate_limit()
            
            signed_in_user = await self._retry_with_backoff(
                self.client.sign_in,
                self.phone_number,  # Phone number is required
                self.phone_code_hash,
                code
            )
            
            self._me = signed_in_user
            self.auth_state = AuthState.READY
            logger.info(f"Signed in as {self._me.first_name}")
            return {"success": True}
            
        except SessionPasswordNeeded:
            # 2FA required
            password_hint = await self.client.get_password_hint()
            self.password_hint = password_hint or ""
            self.auth_state = AuthState.WAIT_PASSWORD
            return {"success": True, "needs_password": True, "hint": self.password_hint}
            
        except PhoneCodeInvalid:
            return {"success": False, "error": "Invalid verification code"}
        except PhoneCodeExpired:
            self.auth_state = AuthState.WAIT_PHONE
            return {"success": False, "error": "Code expired. Please request a new one"}
        except FloodWait as e:
            self._set_rate_limit(e.value)
            return {"success": False, "error": f"Too many attempts. Wait {e.value} seconds"}
        except Exception as e:
            logger.error(f"Failed to verify code: {e}")
            return {"success": False, "error": str(e)}

    async def send_password(self, password: str) -> Dict[str, Any]:
        """Submit 2FA password"""
        try:
            await self._check_rate_limit()
            
            user = await self._retry_with_backoff(
                self.client.check_password,
                password
            )
            
            self._me = user
            self.auth_state = AuthState.READY
            logger.info(f"2FA verified, signed in as {self._me.first_name}")
            return {"success": True}
            
        except PasswordHashInvalid:
            return {"success": False, "error": "Incorrect password"}
        except FloodWait as e:
            self._set_rate_limit(e.value)
            return {"success": False, "error": f"Too many attempts. Wait {e.value} seconds"}
        except Exception as e:
            logger.error(f"Failed to verify password: {e}")
            return {"success": False, "error": str(e)}

    async def logout(self) -> Dict[str, Any]:
        """Logout and clear session"""
        try:
            if self.client and self.client.is_connected:
                await self.client.log_out()
            
            # Clean up session file
            session_file = SESSION_DIR / f"{SESSION_NAME}.session"
            if session_file.exists():
                session_file.unlink()
            
            self.auth_state = AuthState.LOGGED_OUT
            self._me = None
            logger.info("Logged out successfully")
            return {"success": True}
            
        except Exception as e:
            logger.error(f"Logout error: {e}")
            return {"success": False, "error": str(e)}

    async def get_auth_state(self) -> Dict[str, Any]:
        """Get current authentication state"""
        return {
            "type": self.auth_state,
            "hint": self.password_hint if self.auth_state == AuthState.WAIT_PASSWORD else None
        }

    async def get_media_files(self, offset_id: int = 0, limit: int = 50) -> List[Dict[str, Any]]:
        """
        Fetch media files from Saved Messages
        Returns video and document files only
        """
        if self.auth_state != AuthState.READY:
            return []
        
        try:
            await self._check_rate_limit()
            
            # Get Saved Messages (chat with self)
            me = self._me or await self.client.get_me()
            
            media_files = []
            
            async for message in self.client.get_chat_history(
                chat_id=me.id,
                offset_id=offset_id,
                limit=limit
            ):
                media = self._extract_media(message)
                if media:
                    media_files.append(media)
            
            logger.info(f"Fetched {len(media_files)} media files")
            return media_files
            
        except FloodWait as e:
            self._set_rate_limit(e.value)
            logger.warning(f"Rate limited, waiting {e.value}s")
            return []
        except Exception as e:
            logger.error(f"Failed to fetch media: {e}")
            return []

    async def search_media_files(self, query: str, limit: int = 50) -> List[Dict[str, Any]]:
        """Search media files by name in Saved Messages"""
        if self.auth_state != AuthState.READY:
            return []
        
        try:
            await self._check_rate_limit()
            
            me = self._me or await self.client.get_me()
            
            media_files = []
            query_lower = query.lower()
            
            async for message in self.client.search_messages(
                chat_id=me.id,
                query=query,
                limit=limit * 2  # Search more to filter
            ):
                media = self._extract_media(message)
                if media and query_lower in media["file_name"].lower():
                    media_files.append(media)
                    if len(media_files) >= limit:
                        break
            
            return media_files
            
        except FloodWait as e:
            self._set_rate_limit(e.value)
            return []
        except Exception as e:
            logger.error(f"Search failed: {e}")
            return []

    async def stream_file(
        self,
        message_id: int,
        offset: int = 0,
        limit: int = 0
    ) -> AsyncGenerator[bytes, None]:
        """
        Stream file chunks directly from Telegram
        ZERO DISK USAGE - bytes go directly to response
        
        Args:
            message_id: Message ID containing the file
            offset: Start byte offset (for Range requests)
            limit: Number of bytes to stream (0 = entire file)
        """
        if self.auth_state != AuthState.READY:
            return
        
        stream_id = message_id
        CHUNK_SIZE = 1024 * 1024  # 1 MiB - Pyrogram's chunk size
        
        try:
            await self._check_rate_limit()
            
            me = self._me or await self.client.get_me()
            
            # Get the message
            message = await self._retry_with_backoff(
                self.client.get_messages,
                me.id,
                message_id
            )
            
            if not message or not message.media:
                logger.error(f"Message {message_id} not found or has no media")
                return
            
            # Calculate chunk offset and limit
            # Pyrogram works with chunks (1 MiB each), not bytes
            chunk_offset = offset // CHUNK_SIZE
            bytes_to_skip = offset % CHUNK_SIZE  # Bytes to skip in first chunk
            
            bytes_sent = 0
            target_bytes = limit if limit > 0 else float('inf')
            first_chunk = True
            
            logger.info(f"Streaming message {message_id}: byte_offset={offset}, chunk_offset={chunk_offset}, bytes_to_skip={bytes_to_skip}")
            
            async for chunk in self.client.stream_media(message, offset=chunk_offset):
                # Check if stream was cancelled
                if stream_id in self._active_streams and self._active_streams[stream_id].cancelled():
                    logger.info(f"Stream {stream_id} cancelled")
                    break
                
                data = chunk
                
                # For first chunk, skip the initial bytes if needed
                if first_chunk and bytes_to_skip > 0:
                    data = chunk[bytes_to_skip:]
                    first_chunk = False
                
                # Check if we need to trim the last chunk
                remaining = target_bytes - bytes_sent
                if len(data) > remaining:
                    data = data[:int(remaining)]
                
                if data:
                    yield data
                    bytes_sent += len(data)
                
                if bytes_sent >= target_bytes:
                    break
            
            logger.info(f"Streamed {bytes_sent} bytes for message {message_id}")
            
        except FloodWait as e:
            self._set_rate_limit(e.value)
            logger.warning(f"Stream rate limited: {e.value}s")
        except asyncio.CancelledError:
            logger.info(f"Stream {stream_id} cancelled by client")
        except Exception as e:
            logger.error(f"Stream error for {message_id}: {e}")
        finally:
            # Cleanup
            if stream_id in self._active_streams:
                del self._active_streams[stream_id]

    async def get_file_size(self, message_id: int) -> Optional[int]:
        """Get file size for a message"""
        try:
            me = self._me or await self.client.get_me()
            message = await self.client.get_messages(me.id, message_id)
            
            if message and message.media:
                if message.video:
                    return message.video.file_size
                elif message.document:
                    return message.document.file_size
                elif message.audio:
                    return message.audio.file_size
            
            return None
        except Exception as e:
            logger.error(f"Failed to get file size: {e}")
            return None

    def cancel_stream(self, message_id: int) -> None:
        """Cancel an active stream (for seeking)"""
        if message_id in self._active_streams:
            self._active_streams[message_id].cancel()
            del self._active_streams[message_id]
            logger.info(f"Cancelled stream for message {message_id}")

    def _extract_media(self, message: Message) -> Optional[Dict[str, Any]]:
        """Extract media file info from a message"""
        if not message:
            return None
        
        media_type = None
        file_name = ""
        file_size = 0
        mime_type = ""
        duration = None
        width = None
        height = None
        file_id = None
        thumb_file_id = None  # Telegram thumbnail
        
        if message.video:
            media_type = "video"
            file_name = message.video.file_name or f"video_{message.id}.mp4"
            file_size = message.video.file_size
            mime_type = message.video.mime_type or "video/mp4"
            duration = message.video.duration
            width = message.video.width
            height = message.video.height
            file_id = message.video.file_id
            # Get thumbnail - videos have thumbs array
            if message.video.thumbs and len(message.video.thumbs) > 0:
                # Get the highest quality thumb
                best_thumb = max(message.video.thumbs, key=lambda t: (t.width or 0) * (t.height or 0))
                thumb_file_id = best_thumb.file_id
            
        elif message.document:
            mime = message.document.mime_type or ""
            # Only include streamable documents
            if not self._is_streamable_mime(mime):
                return None
            
            media_type = "document"
            file_name = message.document.file_name or f"file_{message.id}"
            file_size = message.document.file_size
            mime_type = mime
            file_id = message.document.file_id
            # Documents can also have thumbs
            if message.document.thumbs and len(message.document.thumbs) > 0:
                best_thumb = max(message.document.thumbs, key=lambda t: (t.width or 0) * (t.height or 0))
                thumb_file_id = best_thumb.file_id
            
        elif message.audio:
            media_type = "audio"
            file_name = message.audio.file_name or f"audio_{message.id}.mp3"
            file_size = message.audio.file_size
            mime_type = message.audio.mime_type or "audio/mpeg"
            duration = message.audio.duration
            file_id = message.audio.file_id
            
        else:
            return None
        
        return {
            "message_id": message.id,
            "file_id": file_id,
            "file_name": file_name,
            "file_size": file_size,
            "mime_type": mime_type,
            "date": int(message.date.timestamp()) if message.date else 0,
            "media_type": media_type,
            "duration": duration,
            "width": width,
            "height": height,
            "thumb_file_id": thumb_file_id,  # Include thumbnail file_id
        }

    async def get_thumbnail(self, message_id: int) -> Optional[bytes]:
        """Download and return thumbnail bytes for a video message"""
        if self.auth_state != AuthState.READY:
            return None
        
        try:
            me = self._me or await self.client.get_me()
            message = await self.client.get_messages(me.id, message_id)
            
            if not message:
                logger.warning(f"Message {message_id} not found")
                return None
            
            # Get thumb from video or document
            thumbs = None
            if message.video and message.video.thumbs:
                thumbs = message.video.thumbs
            elif message.document and message.document.thumbs:
                thumbs = message.document.thumbs
            
            if not thumbs:
                logger.warning(f"No thumbs for message {message_id}")
                return None
            
            # Get best quality thumb
            best_thumb = max(thumbs, key=lambda t: (t.width or 0) * (t.height or 0))
            
            # Download thumbnail to memory using in_memory=True
            # This returns a BytesIO object
            thumb_io = await self.client.download_media(
                best_thumb.file_id,
                in_memory=True
            )
            
            if thumb_io:
                return thumb_io.getvalue()
            return None
            
        except Exception as e:
            logger.error(f"Failed to get thumbnail for {message_id}: {e}")
            return None

    async def get_user_info(self) -> Optional[Dict[str, Any]]:
        """Get current user info"""
        if self.auth_state != AuthState.READY:
            return None
        
        try:
            me = self._me or await self.client.get_me()
            self._me = me
            
            return {
                "id": me.id,
                "first_name": me.first_name,
                "last_name": me.last_name,
                "username": me.username,
                "phone_number": me.phone_number,
                "has_photo": bool(me.photo)
            }
        except Exception as e:
            logger.error(f"Failed to get user info: {e}")
            return None

    async def get_profile_photo(self) -> Optional[bytes]:
        """Download and return user profile photo bytes"""
        if self.auth_state != AuthState.READY:
            return None
        
        try:
            me = self._me or await self.client.get_me()
            
            if not me.photo:
                return None
                
            # Download small profile photo to memory
            photo_io = await self.client.download_media(
                me.photo.small_file_id,
                in_memory=True
            )
            
            if photo_io:
                return photo_io.getvalue()
            return None
            
        except Exception as e:
            logger.error(f"Failed to get profile photo: {e}")
            return None

    def _is_streamable_mime(self, mime: str) -> bool:
        """Check if MIME type is streamable"""
        return (
            mime.startswith("video/") or
            mime.startswith("audio/") or
            mime in ("application/octet-stream", "application/x-matroska", "application/mp4")
        )

    async def _retry_with_backoff(self, func, *args, **kwargs):
        """Execute function with retry and exponential backoff"""
        last_error = None
        
        for attempt in range(MAX_RETRIES):
            try:
                return await func(*args, **kwargs)
            except FloodWait as e:
                self._set_rate_limit(e.value)
                if attempt < MAX_RETRIES - 1:
                    await asyncio.sleep(e.value)
                else:
                    raise
            except RPCError as e:
                last_error = e
                if attempt < MAX_RETRIES - 1:
                    delay = RETRY_DELAY * (2 ** attempt)
                    logger.warning(f"Retry {attempt + 1}/{MAX_RETRIES} after {delay}s: {e}")
                    await asyncio.sleep(delay)
                else:
                    raise
        
        raise last_error

    async def _check_rate_limit(self) -> None:
        """Check and wait for rate limit if needed"""
        if self._rate_limit_until > time.time():
            wait_time = self._rate_limit_until - time.time()
            logger.info(f"Rate limited, waiting {wait_time:.1f}s")
            await asyncio.sleep(wait_time)

    def _set_rate_limit(self, seconds: int) -> None:
        """Set rate limit expiry time"""
        self._rate_limit_until = time.time() + seconds
        logger.warning(f"Rate limit set for {seconds}s")

    async def cleanup(self) -> None:
        """Cleanup resources"""
        # Cancel all active streams
        for stream_id, task in list(self._active_streams.items()):
            task.cancel()
        self._active_streams.clear()
        
        # Disconnect client (handle already terminated)
        try:
            if self.client and self.client.is_connected:
                await self.client.stop()
        except ConnectionError:
            pass  # Already terminated
        except Exception as e:
            logger.warning(f"Cleanup warning: {e}")
        
        logger.info("Client cleanup complete")


# Lazy singleton - only create when first accessed
_telegram_client_instance: Optional[TelegramClient] = None

def get_telegram_client() -> TelegramClient:
    """Get or create the telegram client singleton"""
    global _telegram_client_instance
    if _telegram_client_instance is None:
        _telegram_client_instance = TelegramClient()
    return _telegram_client_instance

# For backward compatibility
telegram_client = None  # Will be set by main.py after event loop starts

