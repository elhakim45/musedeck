#!/usr/bin/env python3
"""Sisipkan izin mikrofon ke AndroidManifest.xml hasil `cap add android`.

Dibutuhkan agar dikte Web Speech / getUserMedia di WebView bisa meminta
akses mikrofon di perangkat (sejauh didukung WebView perangkat).
"""
import pathlib
import sys

manifest = pathlib.Path("android/app/src/main/AndroidManifest.xml")
text = manifest.read_text(encoding="utf-8")

additions = []
if "android.permission.RECORD_AUDIO" not in text:
    additions.append('    <uses-permission android:name="android.permission.RECORD_AUDIO" />')
if "android.hardware.microphone" not in text:
    additions.append('    <uses-feature android:name="android.hardware.microphone" android:required="false" />')
if "android.permission.MODIFY_AUDIO_SETTINGS" not in text:
    additions.append('    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />')

if additions:
    block = "\n" + "\n".join(additions) + "\n"
    if "</manifest>" not in text:
        sys.exit("AndroidManifest.xml tidak memuat </manifest>")
    text = text.replace("</manifest>", block + "</manifest>")
    manifest.write_text(text, encoding="utf-8")
    print("Izin ditambahkan:", len(additions))
else:
    print("Izin mikrofon sudah ada, tidak diubah.")

print(manifest.read_text(encoding="utf-8"))
