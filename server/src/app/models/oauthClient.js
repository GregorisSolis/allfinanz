const mongoose = require('../../database');

const OAuthClientSchema = new mongoose.Schema({
    clientId: { type: String, required: true, unique: true },
    clientSecretHash: { type: String },
    clientName: { type: String, default: 'Cliente MCP' },
    redirectUris: { type: [String], required: true },
    grantTypes: { type: [String], default: ['authorization_code', 'refresh_token'] },
    responseTypes: { type: [String], default: ['code'] },
    tokenEndpointAuthMethod: {
        type: String,
        enum: ['none', 'client_secret_post', 'client_secret_basic'],
        default: 'none'
    },
    scopes: { type: [String], default: ['allfinanz:read'] },
    createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('OAuthClient', OAuthClientSchema);
