const mongoose = require('../../database');

const OAuthAccessTokenRevocationSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true },
    clientId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, required: true, default: Date.now }
});

OAuthAccessTokenRevocationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OAuthAccessTokenRevocation', OAuthAccessTokenRevocationSchema);
