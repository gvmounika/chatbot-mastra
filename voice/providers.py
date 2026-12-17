"""Pick the speech-to-text and text-to-speech provider from .env, so they can be compared.

    VOICE_STT = google | sarvam | azure | deepgram      (default google)
    VOICE_TTS = google | sarvam | azure | elevenlabs    (default google)

Listening and speaking are chosen separately, so any mix works (e.g. Deepgram ears, Azure voice).
Each provider needs its own key; a missing key fails at start-up with the variable to set.

Shared settings:
    VOICE_LANGUAGE        language to speak, and to listen in when only one is allowed (default hi-IN)
    VOICE_STT_LANGUAGES   candidates for providers that take several (default hi-IN,en-IN,te-IN)
    VOICE_STT_MODEL / VOICE_TTS_MODEL / VOICE_TTS_VOICE   optional overrides of the defaults below
"""

from __future__ import annotations

import os

from pipecat.transcriptions.language import Language

STT_PROVIDERS = ("google", "sarvam", "azure", "deepgram")
TTS_PROVIDERS = ("google", "sarvam", "azure", "elevenlabs")

# Azure neural voices per language (female voices; set VOICE_TTS_VOICE for others).
# ElevenLabs stock voice (the same default LiveKit uses); pick any voice id from the ElevenLabs library.
_ELEVEN_VOICE = "hpp4J3VqNfWAUOO0d1Us"
_AZURE_VOICES = {"hi-IN": "hi-IN-SwaraNeural", "te-IN": "te-IN-ShrutiNeural", "en-IN": "en-IN-NeerjaNeural"}


def _env(name: str, default: str | None = None) -> str | None:
    value = os.getenv(name, "").strip()
    return value or default


def _require(*names: str) -> None:
    missing = [n for n in names if not _env(n)]
    if missing:
        raise RuntimeError(f"Voice provider needs {', '.join(missing)} in .env")


def _google_credentials() -> str:
    _require("GOOGLE_APPLICATION_CREDENTIALS")  # path to a service-account JSON key file
    path = _env("GOOGLE_APPLICATION_CREDENTIALS")
    if not os.path.isfile(path):
        raise RuntimeError(f"GOOGLE_APPLICATION_CREDENTIALS points to {path!r}, which does not exist")
    return path


def _languages() -> list[str]:
    return [lang.strip() for lang in (_env("VOICE_STT_LANGUAGES", "hi-IN,en-IN,te-IN") or "").split(",") if lang.strip()]


def build_stt(provider: str | None = None):
    provider = (provider or _env("VOICE_STT", "google")).lower()
    model = _env("VOICE_STT_MODEL")

    if provider == "google":
        from pipecat.services.google.stt import GoogleSTTService
        return GoogleSTTService(
            credentials_path=_google_credentials(),
            # Chirp models are regional; "us" is a multi-region endpoint that serves them.
            location=_env("GOOGLE_SPEECH_LOCATION", "us"),
            settings=GoogleSTTService.Settings(model=model or "chirp_3",
                                               languages=[Language(lang) for lang in _languages()]),
        )
    if provider == "sarvam":
        from pipecat.services.sarvam.stt import SarvamSTTService
        _require("SARVAM_API_KEY")
        return SarvamSTTService(
            api_key=_env("SARVAM_API_KEY"),
            # translit = Hindi/Telugu words in Latin script ("kal 20 packet bhejna");
            # codemix keeps native script; transcribe = plain transcription.
            mode=_env("VOICE_STT_MODE", "translit"),
            settings=SarvamSTTService.Settings(model=model or "saaras:v4"),  # language auto-detected
        )
    if provider == "azure":
        from pipecat.services.azure.stt import AzureSTTService
        _require("AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION")
        # Pipecat's Azure service listens in one language: the first of VOICE_STT_LANGUAGES.
        return AzureSTTService(api_key=_env("AZURE_SPEECH_KEY"), region=_env("AZURE_SPEECH_REGION"),
                               language=Language(_languages()[0]))
    if provider == "deepgram":
        from pipecat.services.deepgram.stt import DeepgramSTTService
        _require("DEEPGRAM_API_KEY")
        # language="multi" = Nova-3 multilingual mode, handles Hindi-English code-switching.
        # Telugu is not in Deepgram's multilingual set: prefer google, sarvam or azure for Telugu.
        return DeepgramSTTService(api_key=_env("DEEPGRAM_API_KEY"),
                                  settings=DeepgramSTTService.Settings(model=model or "nova-3", language="multi"))
    raise ValueError(f"VOICE_STT={provider!r}; choose one of {', '.join(STT_PROVIDERS)}")


def build_tts(provider: str | None = None):
    provider = (provider or _env("VOICE_TTS", "google")).lower()
    language = _env("VOICE_LANGUAGE", "hi-IN")
    model, voice = _env("VOICE_TTS_MODEL"), _env("VOICE_TTS_VOICE")

    if provider == "google":
        from pipecat.services.google.tts import GoogleTTSService
        return GoogleTTSService(
            credentials_path=_google_credentials(),
            settings=GoogleTTSService.Settings(voice=voice or f"{language}-Chirp3-HD-Charon",
                                               language=Language(language)),
        )
    if provider == "sarvam":
        from pipecat.services.sarvam.tts import SarvamTTSService
        _require("SARVAM_API_KEY")
        return SarvamTTSService(
            api_key=_env("SARVAM_API_KEY"),
            settings=SarvamTTSService.Settings(model=model or "bulbul:v3", voice=voice or "shubh",
                                               language=Language(language)),
        )
    if provider == "azure":
        from pipecat.services.azure.tts import AzureTTSService
        _require("AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION")
        return AzureTTSService(
            api_key=_env("AZURE_SPEECH_KEY"), region=_env("AZURE_SPEECH_REGION"),
            settings=AzureTTSService.Settings(voice=voice or _AZURE_VOICES.get(language, "hi-IN-SwaraNeural"),
                                              language=Language(language)),
        )
    if provider == "elevenlabs":
        from pipecat.services.elevenlabs.tts import ElevenLabsTTSService
        _require("ELEVENLABS_API_KEY")
        settings = ElevenLabsTTSService.Settings(model=model or "eleven_flash_v2_5", voice=voice or _ELEVEN_VOICE,
                                                 language=Language(language.split("-")[0]))
        return ElevenLabsTTSService(api_key=_env("ELEVENLABS_API_KEY"), settings=settings)
    raise ValueError(f"VOICE_TTS={provider!r}; choose one of {', '.join(TTS_PROVIDERS)}")
