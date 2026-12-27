const mongoose = require('../../database');

const OAuthAuthorizationCodeSchema = new mongoose.Schema({
    codeHash: { type: String, required: true, unique: true },
    clientId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    redirectUri: { type: String, required: true },
    scopes: { type: [String], required: true },
    codeChallenge: { type: String, required: true },
    resource: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date },
    createdAt: { type: Date, default: Date.now }
});

OAuthAuthorizationCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OAuthAuthorizationCode', OAuthAuthorizationCodeSchema);
