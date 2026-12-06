"""Host-enforced tools for the optional SDK bridge; no shell or network tools."""
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile

# ".revunio", ".vyrun" and ".harness" are former state directory names that may still exist in user repositories.
DENIED_PARTS = {".git", ".chalko", ".revunio", ".vyrun", ".harness", ".aws", ".ssh", ".gnupg", "secrets", ".secrets", "credentials"}
DENIED_NAME = re.compile(r"^(?:\.env.*|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519).*|service[-_]account.*\.json)$|\.(?:pem|key|p12|pfx)$", re.I)
class FileScope:
    def __init__(self, root, files, writable_files=()):
        self.root = Path(root).resolve(strict=True)
        if not self.root.is_dir() or not isinstance(files, list) or len(files) > 20000:
            raise ValueError("Invalid repository scope")
        self.files = set()
        for name in files:
            self.validate_name(name)
            self.files.add(name)
        self.writable_files = set(writable_files)
        if not self.writable_files <= self.files:
            raise ValueError("Write scope exceeds read scope")
        self.read_files = set()
        self.written_files = set()
    @staticmethod
    def validate_name(name):
        if not isinstance(name, str) or not name or "\\" in name or ":" in name or "\0" in name:
            raise ValueError("Invalid relative path")
        parts = name.split("/")
        if any(p in ("", ".", "..") or p.casefold() in DENIED_PARTS or DENIED_NAME.search(p) for p in parts):
            raise PermissionError("Path is private or outside scope")
        if name.startswith("/") or name.casefold() == ".codex/config.toml":
            raise PermissionError("Path is private or outside scope")
    def path(self, name, write=False):
        self.validate_name(name)
        if name not in (self.writable_files if write else self.files):
            raise PermissionError("Path is outside the assigned scope")
        candidate = self.root
        for part in name.split("/"):
            candidate = candidate / part
            info = candidate.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
                raise PermissionError("Linked paths are forbidden")
        if not candidate.resolve(strict=True).is_relative_to(self.root):
            raise PermissionError("Path leaves the repository")
        if not candidate.is_file() or candidate.stat().st_nlink != 1:
            raise PermissionError("Only regular unlinked files are supported")
        return candidate
    def read(self, name, start_line=1, end_line=200):
        if type(start_line) is not int or type(end_line) is not int or start_line < 1 or end_line < start_line or end_line - start_line >= 500:
            raise ValueError("Read at most 500 lines with positive bounds")
        candidate = self.path(name)
        if candidate.stat().st_size > 8 * 1024 * 1024:
            raise ValueError("File exceeds the read budget")
        with candidate.open("rb") as stream:
            raw = stream.read(8 * 1024 * 1024 + 1)
        if len(raw) > 8 * 1024 * 1024 or b"\0" in raw:
            raise ValueError("Binary or oversized file")
        text = raw.decode("utf-8-sig", errors="strict")
        lines = text.splitlines(keepends=True)
        selected = "".join(lines[start_line-1:end_line])
        if len(selected.encode("utf-8")) > 512 * 1024:
            raise ValueError("Requested lines exceed the response budget")
        self.read_files.add(name)
        return {"path": name, "start_line": start_line, "end_line": min(end_line, len(lines)), "total_lines": len(lines), "sha256": hashlib.sha256(raw).hexdigest(), "content": selected}
    def write(self, name, expected_sha256, content):
        if not isinstance(content, str) or "\0" in content or len(content.encode("utf-8")) > 1024 * 1024:
            raise ValueError("Invalid write content")
        if not isinstance(expected_sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha256):
            raise ValueError("Supply the exact current SHA-256 from read_file")
        candidate = self.path(name, write=True)
        before = candidate.read_bytes()
        if hashlib.sha256(before).hexdigest() != expected_sha256:
            raise ValueError("File changed since inspection")
        # Write beside the source and atomically replace. Revalidate before replace.
        temp_name = None
        try:
            with tempfile.NamedTemporaryFile(dir=candidate.parent, prefix=".chalko-edit-", delete=False) as stream:
                temp_name = stream.name
                stream.write(content.encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
            self.path(name, write=True)
            if candidate.read_bytes() != before:
                raise ValueError("File changed during edit")
            os.chmod(temp_name, stat.S_IMODE(candidate.stat().st_mode))
            os.replace(temp_name, candidate)
            self.written_files.add(name)
        finally:
            if temp_name and os.path.exists(temp_name):
                os.unlink(temp_name)
        return {"path": name, "sha256": hashlib.sha256(content.encode("utf-8")).hexdigest()}
