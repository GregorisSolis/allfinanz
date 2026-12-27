const mongoose = require('../../database');

const OAuthAuthorizationRequestSchema = new mongoose.Schema({
    requestId: { type: String, required: true, unique: true },
    clientId: { type: String, required: true },
    redirectUri: { type: String, required: true },
    scopes: { type: [String], required: true },
    state: { type: String },
    codeChallenge: { type: String, required: true },
    resource: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now }
});

OAuthAuthorizationRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OAuthAuthorizationRequest', OAuthAuthorizationRequestSchema);
