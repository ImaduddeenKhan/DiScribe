'use strict';
/**
 * pcm-processing.js — Pure audio utility functions
 * ==================================================
 * Stereo→mono downmix, RMS energy computation, and WAV encoding.
 * All functions are stateless and side-effect free.
 */

const cfg = require('../core/settings');

/**
 * Downmix int16 LE stereo PCM to mono by averaging L + R channels.
 * Equivalent to Python's audioop.tomono(pcm, 2, 0.5, 0.5).
 * @param {Buffer} stereoData
 * @returns {Buffer} mono PCM (same sample rate, half the byte count)
 */
function downmixToMono(stereoData) {
    const frameCount = Math.floor(stereoData.length / 4); // 4 bytes per stereo frame (2×int16)
    const monoData = Buffer.allocUnsafe(frameCount * 2);
    for (let i = 0; i < frameCount; i++) {
        const leftSample  = stereoData.readInt16LE(i * 4);
        const rightSample = stereoData.readInt16LE(i * 4 + 2);
        monoData.writeInt16LE(Math.trunc((leftSample + rightSample) / 2), i * 2);
    }
    return monoData;
}

/**
 * Compute RMS energy of mono int16 PCM.
 * @param {Buffer} monoData
 * @returns {number} RMS value
 */
function computeRmsEnergy(monoData) {
    if (monoData.length < 4) return 0;
    const sampleCount = Math.floor(monoData.length / 2);
    let squaredSum = 0;
    for (let i = 0; i < sampleCount; i++) {
        const sample = monoData.readInt16LE(i * 2);
        squaredSum += sample * sample;
    }
    return Math.sqrt(squaredSum / sampleCount);
}

/**
 * Returns true when the RMS energy of mono int16 PCM exceeds
 * the configured voice-activity threshold.
 * @param {Buffer} monoData
 * @returns {boolean}
 */
function detectsVoice(monoData) {
    return computeRmsEnergy(monoData) > cfg.VAD_ENERGY_FLOOR;
}

/**
 * Wrap mono 48 kHz int16 PCM in a RIFF/WAV container (44-byte header).
 * @param {Buffer} monoData
 * @returns {Buffer} Complete WAV file bytes
 */
function encodeAsWav(monoData) {
    const payloadLen = monoData.length;
    const header = Buffer.allocUnsafe(44);
    header.write('RIFF', 0,  'ascii');
    header.writeUInt32LE(36 + payloadLen, 4);
    header.write('WAVE', 8,  'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);                                       // subchunk1 size (PCM)
    header.writeUInt16LE(1,  20);                                       // audio format = PCM
    header.writeUInt16LE(1,  22);                                       // channels = mono
    header.writeUInt32LE(cfg.PCM_SAMPLE_RATE, 24);                      // sample rate
    header.writeUInt32LE(cfg.PCM_SAMPLE_RATE * cfg.PCM_SAMPLE_WIDTH, 28); // byte rate
    header.writeUInt16LE(cfg.PCM_SAMPLE_WIDTH, 32);                     // block align
    header.writeUInt16LE(16, 34);                                       // bits per sample
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(payloadLen, 40);
    return Buffer.concat([header, monoData]);
}

module.exports = {
    downmixToMono,
    computeRmsEnergy,
    detectsVoice,
    encodeAsWav,
};
