const crypto = require('node:crypto');

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('base64url');
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function sha256Base64Url(value) {
    return crypto.createHash('sha256').update(String(value)).digest('base64url');
}

function safeEqualStrings(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false;

    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    if (leftBuffer.length !== rightBuffer.length) return false;

    return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function isPkceVerifierFormat(value) {
    return typeof value === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(value);
}

function isPkceChallengeFormat(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function verifyPkceS256(verifier, challenge) {
    if (!isPkceVerifierFormat(verifier) || !isPkceChallengeFormat(challenge)) return false;
    return safeEqualStrings(sha256Base64Url(verifier), challenge);
}

module.exports = {
    randomToken,
    sha256Hex,
    sha256Base64Url,
    safeEqualStrings,
    isPkceVerifierFormat,
    isPkceChallengeFormat,
    verifyPkceS256
};
