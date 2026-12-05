"""Reader for Java Object Serialization streams (the ``AC ED 00 05`` blobs Pega stores for values such as ``ValidationMap``).

This only *parses* the stream into plain data. It never loads a class or runs any code, so a hostile blob can at worst be
rejected: every read is bounds-checked, sizes are checked against the bytes that remain, and nesting is limited.

    decode(data) -> JSON-friendly value        raises JavaSerialError when the stream is not one this reader fully understands

Standard collections are read into ``{"@class": name, "entries": [...]}`` (maps), ``{"@class": name, "items": [...]}`` (lists, sets) and
boxed values into their plain value. Any other object is ``{"@class": name, "fields": {...}}``. A stream is accepted only when it
is consumed exactly; anything else raises, and the caller then keeps the raw bytes and reports the value as not decoded.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field
from typing import Any

MAGIC = b"\xac\xed\x00\x05"
MAX_DEPTH = 64

TC_NULL, TC_REFERENCE, TC_CLASSDESC, TC_OBJECT, TC_STRING, TC_ARRAY, TC_CLASS = 0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76
TC_BLOCKDATA, TC_ENDBLOCKDATA, TC_RESET, TC_BLOCKDATALONG, TC_EXCEPTION, TC_LONGSTRING = 0x77, 0x78, 0x79, 0x7A, 0x7B, 0x7C
TC_PROXYCLASSDESC, TC_ENUM = 0x7D, 0x7E
BASE_HANDLE = 0x7E0000
SC_WRITE_METHOD, SC_SERIALIZABLE, SC_EXTERNALIZABLE, SC_BLOCK_DATA, SC_ENUM = 0x01, 0x02, 0x04, 0x08, 0x10

_BOXED = {"java.lang.Integer", "java.lang.Long", "java.lang.Short", "java.lang.Byte", "java.lang.Boolean",
          "java.lang.Double", "java.lang.Float", "java.lang.Character"}
_MAPS = {"java.util.HashMap", "java.util.LinkedHashMap", "java.util.Hashtable", "java.util.TreeMap", "java.util.IdentityHashMap",
         "java.util.concurrent.ConcurrentHashMap"}
_LISTS = {"java.util.ArrayList", "java.util.LinkedList", "java.util.Vector", "java.util.HashSet", "java.util.LinkedHashSet",
          "java.util.TreeSet", "java.util.ArrayDeque"}


class JavaSerialError(Exception):
    """The stream is not a Java serialization stream this reader fully understands."""


@dataclass
class JavaClass:
    name: str
    flags: int
    fields: list[tuple[str, str, str | None]] = field(default_factory=list)   # (type code, field name, class name for L and [)
    super: "JavaClass | None" = None


@dataclass
class JavaObject:
    cls: JavaClass
    fields: dict[str, Any] = field(default_factory=dict)
    annotations: dict[str, list] = field(default_factory=dict)     # class name -> items written by its writeObject


@dataclass
class JavaEnum:
    class_name: str
    name: str


@dataclass
class JavaClassRef:
    name: str


class _Reader:
    def __init__(self, data: bytes):
        self.d, self.p, self.handles = data, 0, []

    # -- primitives
    def take(self, n: int) -> bytes:
        if n < 0 or self.p + n > len(self.d):
            raise JavaSerialError("stream ends early")
        out = self.d[self.p:self.p + n]
        self.p += n
        return out

    def u8(self) -> int:
        return self.take(1)[0]

    def unpack(self, fmt: str):
        return struct.unpack(">" + fmt, self.take(struct.calcsize(">" + fmt)))[0]

    def peek(self) -> int:
        if self.p >= len(self.d):
            raise JavaSerialError("stream ends early")
        return self.d[self.p]

    def utf(self) -> str:
        return self.take(self.unpack("H")).decode("utf-8", "replace")

    def long_utf(self) -> str:
        n = self.unpack("q")
        if n < 0 or n > len(self.d):
            raise JavaSerialError("bad long string length")
        return self.take(n).decode("utf-8", "replace")

    def new_handle(self, value):
        self.handles.append(value)
        return len(self.handles) - 1

    # -- grammar
    def stream(self):
        if self.take(4) != MAGIC:
            raise JavaSerialError("not a Java serialization stream")
        items = []
        while self.p < len(self.d):
            items.append(self.content(0))
        if not items:
            raise JavaSerialError("empty stream")
        return items

    def content(self, depth: int):
        if depth > MAX_DEPTH:
            raise JavaSerialError("nesting too deep")
        tc = self.u8()
        if tc == TC_NULL:
            return None
        if tc == TC_REFERENCE:
            idx = self.unpack("i") - BASE_HANDLE
            if not 0 <= idx < len(self.handles):
                raise JavaSerialError("reference to an unknown handle")
            return self.handles[idx]
        if tc == TC_STRING:
            s = self.utf()
            self.new_handle(s)
            return s
        if tc == TC_LONGSTRING:
            s = self.long_utf()
            self.new_handle(s)
            return s
        if tc == TC_OBJECT:
            return self.new_object(depth)
        if tc == TC_ARRAY:
            return self.new_array(depth)
        if tc == TC_ENUM:
            cls = self.class_desc(depth + 1)
            slot = self.new_handle(None)
            name = self.content(depth + 1)
            if not isinstance(name, str):
                raise JavaSerialError("enum constant name is not a string")
            value = JavaEnum(cls.name if cls else "", name)
            self.handles[slot] = value
            return value
        if tc == TC_CLASS:
            cls = self.class_desc(depth + 1)
            value = JavaClassRef(cls.name if cls else "")
            self.new_handle(value)
            return value
        if tc in (TC_CLASSDESC, TC_PROXYCLASSDESC):
            self.p -= 1
            return self.class_desc(depth + 1)
        if tc == TC_RESET:
            self.handles.clear()
            return None
        raise JavaSerialError(f"unexpected type code 0x{tc:02x}")

    def class_desc(self, depth: int):
        if depth > MAX_DEPTH:
            raise JavaSerialError("nesting too deep")
        tc = self.u8()
        if tc == TC_NULL:
            return None
        if tc == TC_REFERENCE:
            idx = self.unpack("i") - BASE_HANDLE
            if not 0 <= idx < len(self.handles) or not isinstance(self.handles[idx], JavaClass):
                raise JavaSerialError("reference to an unknown class")
            return self.handles[idx]
        if tc == TC_PROXYCLASSDESC:
            raise JavaSerialError("proxy classes are not supported")
        if tc != TC_CLASSDESC:
            raise JavaSerialError(f"expected a class descriptor, found 0x{tc:02x}")
        name = self.utf()
        self.take(8)                                           # serialVersionUID
        cls = JavaClass(name, 0)
        self.new_handle(cls)
        cls.flags = self.u8()
        for _ in range(self.unpack("H")):
            code = chr(self.u8())
            if code not in "BCDFIJSZL[":
                raise JavaSerialError(f"unknown field type {code!r}")
            fname = self.utf()
            cname = self.content(depth + 1) if code in "L[" else None
            if code in "L[" and not isinstance(cname, str):
                raise JavaSerialError("field class name is not a string")
            cls.fields.append((code, fname, cname))
        self.annotation(depth + 1)                             # class annotations (ignored)
        cls.super = self.class_desc(depth + 1)
        return cls

    def annotation(self, depth: int) -> list:
        """Items written between an object's fields and TC_ENDBLOCKDATA: raw block-data bytes and objects."""
        items: list = []
        while True:
            tc = self.peek()
            if tc == TC_ENDBLOCKDATA:
                self.p += 1
                return items
            if tc == TC_BLOCKDATA:
                self.p += 1
                items.append(self.take(self.u8()))
            elif tc == TC_BLOCKDATALONG:
                self.p += 1
                items.append(self.take(self.unpack("I")))
            else:
                items.append(self.content(depth + 1))

    def new_object(self, depth: int):
        cls = self.class_desc(depth + 1)
        if cls is None:
            raise JavaSerialError("object without a class")
        obj = JavaObject(cls)
        self.new_handle(obj)
        chain = []
        c = cls
        while c is not None:
            chain.append(c)
            c = c.super
        for c in reversed(chain):
            if c.flags & SC_EXTERNALIZABLE:
                if not c.flags & SC_BLOCK_DATA:
                    raise JavaSerialError("externalizable class written without block data")
                obj.annotations[c.name] = self.annotation(depth + 1)
                continue
            if not c.flags & SC_SERIALIZABLE:
                raise JavaSerialError(f"class {c.name} is not serializable")
            for code, fname, _cname in c.fields:
                obj.fields[fname] = self.field_value(code, depth + 1)
            if c.flags & SC_WRITE_METHOD:
                obj.annotations[c.name] = self.annotation(depth + 1)
        return obj

    def field_value(self, code: str, depth: int):
        if code == "B":
            return self.unpack("b")
        if code == "C":
            return chr(self.unpack("H"))
        if code == "D":
            return self.unpack("d")
        if code == "F":
            return self.unpack("f")
        if code == "I":
            return self.unpack("i")
        if code == "J":
            return self.unpack("q")
        if code == "S":
            return self.unpack("h")
        if code == "Z":
            return bool(self.u8())
        return self.content(depth)

    def new_array(self, depth: int):
        cls = self.class_desc(depth + 1)
        if cls is None or not cls.name.startswith("["):
            raise JavaSerialError("array without an array class")
        values: list = []
        self.new_handle(values)
        size = self.unpack("i")
        if size < 0 or size > len(self.d) - self.p + 1:
            raise JavaSerialError("array size exceeds the stream")
        code = cls.name[1]
        for _ in range(size):
            values.append(self.field_value(code if code in "BCDFIJSZ" else "L", depth + 1))
        return values


# --------------------------------------------------------------------------- conversion to plain data
def _plain(value, depth: int = 0):
    if depth > MAX_DEPTH:
        raise JavaSerialError("nesting too deep")
    if isinstance(value, JavaEnum):
        return {"@enum": value.class_name, "name": value.name}
    if isinstance(value, JavaClassRef):
        return {"@classref": value.name}
    if isinstance(value, list):
        return [_plain(v, depth + 1) for v in value]
    if isinstance(value, bytes):
        return {"@bytes": value.hex()}
    if not isinstance(value, JavaObject):
        return value
    name = value.cls.name
    if name in _BOXED:
        return _plain(value.fields.get("value"), depth + 1)
    if name in _MAPS:
        items = _collection_items(value)
        if len(items) % 2:
            raise JavaSerialError(f"{name} has an odd number of key/value items")
        pairs = [{"key": _plain(items[i], depth + 1), "value": _plain(items[i + 1], depth + 1)} for i in range(0, len(items), 2)]
        return {"@class": name, "entries": pairs}
    if name in _LISTS:
        return {"@class": name, "items": [_plain(v, depth + 1) for v in _collection_items(value)]}
    out: dict = {"@class": name, "fields": {k: _plain(v, depth + 1) for k, v in value.fields.items()}}
    extra = {cn: [_plain(v, depth + 1) for v in items] for cn, items in value.annotations.items() if items}
    if extra:
        out["annotations"] = extra
    return out


def _collection_items(obj: JavaObject) -> list:
    """Elements a standard collection wrote: everything in its writeObject data after the leading size/capacity block."""
    items: list = []
    for class_name, ann in obj.annotations.items():
        if class_name in _MAPS or class_name in _LISTS:
            items = [x for x in ann if not isinstance(x, bytes)]
    return items


def decode(data: bytes):
    """Decode one complete serialized stream. A single top-level value is returned as is, several as a list."""
    reader = _Reader(bytes(data))
    contents = reader.stream()
    plain = [_plain(c) for c in contents]
    return plain[0] if len(plain) == 1 else plain
