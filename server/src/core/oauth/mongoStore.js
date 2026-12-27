const OAuthClient = require('../../app/models/oauthClient');
const OAuthAuthorizationRequest = require('../../app/models/oauthAuthorizationRequest');
const OAuthAuthorizationCode = require('../../app/models/oauthAuthorizationCode');
const OAuthRefreshToken = require('../../app/models/oauthRefreshToken');

module.exports = {
    async createClient(data) {
        return OAuthClient.create(data);
    },

    async findClientById(clientId) {
        return OAuthClient.findOne({ clientId });
    },

    async createRequest(data) {
        return OAuthAuthorizationRequest.create(data);
    },

    async findRequest(requestId, now) {
        return OAuthAuthorizationRequest.findOne({
            requestId,
            expiresAt: { $gt: now }
        });
    },

    async consumeRequest(requestId, now) {
        return OAuthAuthorizationRequest.findOneAndDelete({
            requestId,
            expiresAt: { $gt: now }
        });
    },

    async createCode(data) {
        return OAuthAuthorizationCode.create(data);
    },

    async consumeCode({ codeHash, now }) {
        return OAuthAuthorizationCode.findOneAndUpdate(
            {
                codeHash,
                usedAt: null,
                expiresAt: { $gt: now }
            },
            { $set: { usedAt: now } },
            { new: true }
        );
    },

    async createRefreshToken(data) {
        return OAuthRefreshToken.create(data);
    },

    async findRefreshTokenByHash(tokenHash) {
        return OAuthRefreshToken.findOne({ tokenHash });
    },

    async rotateRefreshToken({ tokenHash, now, replacedByHash }) {
        return OAuthRefreshToken.findOneAndUpdate(
            {
                tokenHash,
                revokedAt: null,
                expiresAt: { $gt: now }
            },
            {
                $set: {
                    revokedAt: now,
                    replacedByHash
                }
            },
            { new: true }
        );
    },

    async revokeRefreshFamily(familyId, now) {
        return OAuthRefreshToken.updateMany(
            {
                familyId,
                revokedAt: null
            },
            { $set: { revokedAt: now } }
        );
    }
};
