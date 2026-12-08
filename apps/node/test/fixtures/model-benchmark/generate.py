"""Regenerate synthetic fixtures with local eSpeak NG 1.51 and ffmpeg.

Prompts authored for MODELS-02; no human recording, account or network.
eSpeak NG (GPL-3.0-or-later) is a local synthesis tool, not bundled here.
The synthetic accents/pace are not representative of human conversation.
"""
import ctypes as C
import json
import re
import subprocess
import wave
from array import array
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LIB = C.CDLL('libespeak-ng.so.1')
LIB.espeak_Initialize.argtypes = [C.c_int, C.c_int, C.c_char_p, C.c_int]
RATE = LIB.espeak_Initialize(2, 0, None, 0)
assert RATE > 0
chunks = []
CALLBACK = C.CFUNCTYPE(C.c_int, C.POINTER(C.c_short), C.c_int, C.c_void_p)


@CALLBACK
def receive(samples, count, _events):
    if samples and count:
        chunks.append(C.string_at(samples, count * 2))
    return 0


LIB.espeak_SetSynthCallback.argtypes = [CALLBACK]
LIB.espeak_SetSynthCallback(receive)
LIB.espeak_SetVoiceByName.argtypes = [C.c_char_p]
LIB.espeak_Synth.argtypes = [C.c_char_p, C.c_size_t, C.c_uint, C.c_int,
                            C.c_uint, C.c_uint, C.c_void_p, C.c_void_p]


def synth(text, voice):
    raw = text.encode('utf-8') + b'\0'
    chunks.clear()
    assert LIB.espeak_SetVoiceByName(voice.encode()) == 0
    assert LIB.espeak_Synth(raw, len(raw), 0, 1, 0, 1, None, None) == 0
    assert LIB.espeak_Synchronize() == 0
    pcm = array('h', subprocess.run([
        'ffmpeg', '-loglevel', 'error', '-f', 's16le', '-ar', str(RATE), '-ac', '1',
        '-i', 'pipe:', '-ar', '16000', '-f', 's16le', 'pipe:',
    ], input=b''.join(chunks), check=True, capture_output=True).stdout)
    nonzero = [i for i, sample in enumerate(pcm) if abs(sample) >= 256]
    assert nonzero
    return pcm[nonzero[0]:nonzero[-1] + 1]


for item in json.loads((ROOT / 'fixtures.json').read_text()):
    result = array('h')
    voice = item['voice']
    for chunk in re.split(r'(\{en\}|\{ru\})', item['question']):
        if chunk in ('{en}', '{ru}'):
            voice = 'en-us' if chunk == '{en}' else 'ru'
        elif chunk.strip():
            if result:
                result.extend([0] * 1600)
            result.extend(synth(chunk.strip(), voice))
    # First sample and last sample mark the synthetic acoustic onset and endpoint.
    with wave.open(str(ROOT / (item['id'] + '.wav')), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(result.tobytes())
