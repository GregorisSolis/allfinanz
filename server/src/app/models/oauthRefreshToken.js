const mongoose = require('../../database');

const OAuthRefreshTokenSchema = new mongoose.Schema({
    tokenHash: { type: String, required: true, unique: true },
    familyId: { type: String, required: true, index: true },
    clientId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    scopes: { type: [String], required: true },
    resource: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    replacedByHash: { type: String },
    createdAt: { type: Date, default: Date.now }
});

OAuthRefreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OAuthRefreshToken', OAuthRefreshTokenSchema);
