import json
import sys

from vosk import KaldiRecognizer, Model, SetLogLevel

SAMPLE_RATE = 16_000
CHUNK_BYTES = SAMPLE_RATE * 2 // 10


def send(kind, **details):
    print(json.dumps({"kind": kind, **details}, ensure_ascii=False), flush=True)


def finish(raw_result):
    result = json.loads(raw_result)
    words = result.get("result", [])
    if not words:
        return
    send("piece", text=result["text"],
         confidence=sum(word["conf"] for word in words) / len(words),
         startSec=words[0]["start"], endSec=words[-1]["end"])
    send("pause")
    send("utterance_end")


SetLogLevel(-1)
recognizer = KaldiRecognizer(Model(sys.argv[1]), SAMPLE_RATE)
recognizer.SetWords(True)
previous = ""
while pcm := sys.stdin.buffer.read(CHUNK_BYTES):
    if recognizer.AcceptWaveform(pcm):
        finish(recognizer.Result())
        previous = ""
    else:
        draft = json.loads(recognizer.PartialResult()).get("partial", "")
        if draft != previous:
            send("draft", text=draft)
            previous = draft
finish(recognizer.FinalResult())
