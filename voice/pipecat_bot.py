"""Voice front end for the Mastra chatbot, built on Pipecat.

    browser mic -> SmallWebRTC -> STT -> turn detection (Silero VAD)
        -> MastraChatBridge: POST /chat to the Mastra server (channel="voice")
        -> TTS -> browser speaker
    (STT and TTS providers are chosen in .env, see voice/providers.py; default Google)

Pipecat is Python and the bot is TypeScript, so this process talks to the running Mastra server
over its normal HTTP API. Tools, OFBiz calls, YES/NO confirmation and memory stay in Mastra
unchanged; the bridge sits where an LLM service would normally be in a Pipecat pipeline.

Run (the Mastra server must be running, see README):
    voice/.venv/Scripts/python voice/pipecat_bot.py      then open http://localhost:7860/client
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import httpx
from dotenv import load_dotenv
from loguru import logger

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import (
    Frame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    TTSSpeakFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.runner.types import RunnerArguments
from pipecat.runner.utils import create_transport
from pipecat.transports.base_transport import TransportParams

try:  # works both as `python voice/pipecat_bot.py` and as `python -m voice.pipecat_bot`
    from providers import build_stt, build_tts
    from speech_text import normalize_spoken_reply, to_speech
except ImportError:
    from .providers import build_stt, build_tts
    from .speech_text import normalize_spoken_reply, to_speech

# The repo's .env holds the speech provider keys next to the Mastra settings.
load_dotenv(Path(__file__).resolve().parent.parent / ".env")

MASTRA_URL = os.getenv("VOICE_MASTRA_URL", "http://127.0.0.1:8000")
GREETING = os.getenv("VOICE_GREETING", "Namaste! Daily Orders here. What would you like to order today?")


def last_user_text(context: LLMContext) -> str:
    for message in reversed(context.get_messages()):
        if isinstance(message, dict) and message.get("role") == "user":
            content = message.get("content")
            if isinstance(content, str):
                return content.strip()
            if isinstance(content, list):  # [{"type": "text", "text": "..."}]
                return " ".join(p.get("text", "") for p in content if isinstance(p, dict)).strip()
    return ""


class MastraChatBridge(FrameProcessor):
    """Takes the place of the LLM: one finished user turn in, one spoken reply out."""

    def __init__(self, base_url: str, tenant_id: str, retailer_id: str) -> None:
        super().__init__()
        self.http = httpx.AsyncClient(base_url=base_url, timeout=60)
        self.tenant_id = tenant_id
        self.retailer_id = retailer_id
        self.awaiting_confirmation = False

    async def reply(self, heard: str) -> str:
        message = normalize_spoken_reply(heard, self.awaiting_confirmation)
        logger.info(f"heard={heard!r} -> sent={message!r}")
        body = {"tenant_id": self.tenant_id, "retailer_id": self.retailer_id, "channel": "voice",
                "message": message[:2000]}
        try:
            # shield(): an interruption may cancel this frame, but a confirmation that already
            # reached Mastra must finish so awaiting_confirmation stays correct.
            res = await asyncio.shield(self.http.post("/chat", json=body))
            res.raise_for_status()
            data = res.json()
        except (httpx.HTTPError, ValueError) as exc:
            logger.error(f"Mastra call failed: {exc!r}")
            return "Sorry, I could not reach the order system. Please try again."
        self.awaiting_confirmation = bool(data.get("awaiting_confirmation"))
        logger.info(f"reply={data.get('reply')!r} usage={data.get('usage')}")
        return to_speech(data.get("reply") or "")

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if not isinstance(frame, LLMContextFrame):
            await self.push_frame(frame, direction)
            return
        # Speculative inference runs before the caller has surely finished. Never act on it:
        # a guessed "yes" would place an order.
        if getattr(frame, "speculation", False):
            return
        heard = last_user_text(frame.context)
        if not heard:
            return
        text = await self.reply(heard)
        await self.push_frame(LLMFullResponseStartFrame())
        await self.push_frame(LLMTextFrame(text))
        await self.push_frame(LLMFullResponseEndFrame())

    async def cleanup(self) -> None:
        await self.http.aclose()
        await super().cleanup()


async def run_bot(transport) -> None:
    # Prototype: one fixed retailer. In production, look the retailer up from the caller's
    # phone number (Exotel/Plivo call data) the same way the WhatsApp webhook would.
    tenant_id = os.getenv("VOICE_TENANT_ID", "demo")
    retailer_id = os.getenv("VOICE_RETAILER_ID", "R1001")
    stt = build_stt()  # VOICE_STT in .env: google | sarvam | azure | deepgram
    tts = build_tts()  # VOICE_TTS in .env: google | sarvam | azure | elevenlabs
    bridge = MastraChatBridge(MASTRA_URL, tenant_id, retailer_id)

    # The aggregators give us Pipecat's turn-taking (VAD + end of turn). The context they keep
    # is only a transcript; Mastra Memory holds the real conversation.
    aggregators = LLMContextAggregatorPair(
        LLMContext(), user_params=LLMUserAggregatorParams(vad_analyzer=SileroVADAnalyzer()))

    pipeline = Pipeline([
        transport.input(),
        stt,
        aggregators.user(),
        bridge,
        tts,
        transport.output(),
        aggregators.assistant(),
    ])
    task = PipelineTask(pipeline, params=PipelineParams(enable_metrics=True))

    @transport.event_handler("on_client_connected")
    async def on_client_connected(transport, client):
        logger.info("caller connected")
        await task.queue_frames([TTSSpeakFrame(GREETING)])

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(transport, client):
        logger.info("caller disconnected")
        await task.cancel()

    await PipelineRunner(handle_sigint=False).run(task)


def _audio() -> TransportParams:
    return TransportParams(audio_in_enabled=True, audio_out_enabled=True)


# Transports the dev runner can start. "webrtc" serves a test page at http://localhost:7860/client;
# Indian phone numbers can come in through Exotel or Plivo with the same bot (see README).
transport_params = {"webrtc": _audio, "exotel": _audio, "plivo": _audio, "twilio": _audio}


async def bot(runner_args: RunnerArguments) -> None:
    """Entry point the Pipecat runner calls for each new caller."""
    transport = await create_transport(runner_args, transport_params)
    await run_bot(transport)


if __name__ == "__main__":
    import sys

    # The runner prints a box-drawing banner; Windows consoles default to cp1252 and would crash.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    from pipecat.runner.run import main

    main()
