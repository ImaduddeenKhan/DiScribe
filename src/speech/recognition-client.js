'use strict';
/**
 * recognition-client.js — Deepgram speech-to-text integration
 * =============================================================
 * Wraps the Deepgram SDK for pre-recorded (batch) transcription.
 * Handles WAV submission and result parsing.
 */

const { createClient } = require('@deepgram/sdk');
const cfg = require('../core/settings');

// ─── Lazy-init engine ─────────────────────────────────────────────────────────
const recognitionEngine = cfg.SPEECH_API_KEY
    ? createClient(cfg.SPEECH_API_KEY)
    : null;

/**
 * Parse the raw Deepgram response into a simplified result object.
 * Handles various response shapes (Nova-2, Nova-3, multilingual).
 * @param {object} raw — Deepgram transcription result
 * @returns {{ transcript: string, primaryLanguage: string|null, languageTag: string, confidence: number|null }}
 */
function extractRecognitionResult(raw) {
    const topChoice = raw?.results?.channels?.[0]?.alternatives?.[0];
    const collectedLanguages = [];
    const seenCodes = new Set();

    const trackLanguage = (value) => {
        if (typeof value !== 'string') return;
        const normalized = value.trim().toLowerCase();
        if (!normalized || seenCodes.has(normalized)) return;
        seenCodes.add(normalized);
        collectedLanguages.push(normalized);
    };

    // Collect from all possible locations in the response
    for (const entry of topChoice?.languages ?? []) {
        if (typeof entry === 'string') {
            trackLanguage(entry);
            continue;
        }
        if (entry && typeof entry === 'object') {
            trackLanguage(entry.language);
            trackLanguage(entry.code);
        }
    }

    trackLanguage(raw?.results?.channels?.[0]?.detected_language);
    for (const utterance of raw?.results?.utterances ?? []) trackLanguage(utterance?.language);
    for (const word of topChoice?.words ?? []) trackLanguage(word?.language);

    return {
        transcript: topChoice?.transcript ?? '',
        primaryLanguage: collectedLanguages[0] ?? null,
        languageTag: collectedLanguages.length > 0 ? collectedLanguages.join(',') : 'unknown',
        confidence: topChoice?.confidence ?? null,
    };
}

/**
 * Send a WAV buffer to the Deepgram API for transcription.
 * @param {Buffer} wavPayload
 * @returns {Promise<{ transcript: string, primaryLanguage: string|null, languageTag: string, confidence: number|null }>}
 */
async function transcribeAudio(wavPayload) {
    if (!recognitionEngine) throw new Error('SPEECH_API_KEY (Deepgram) is not configured');

    const { result, error } = await recognitionEngine.listen.prerecorded.transcribeFile(
        wavPayload,
        {
            mimetype:     'audio/wav',
            model:        cfg.RECOGNITION_MODEL,
            language:     cfg.RECOGNITION_LANGUAGE,
            smart_format: true,
            punctuate:    true,
            utterances:   true,
        },
    );

    if (error) throw error;
    return extractRecognitionResult(result);
}

module.exports = {
    recognitionEngine,
    extractRecognitionResult,
    transcribeAudio,
};
