const mongoose = require('../../database');

const OAuthAccessTokenSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true },
    familyId: { type: String, required: true, index: true },
    clientId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date }
});

OAuthAccessTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OAuthAccessToken', OAuthAccessTokenSchema);
