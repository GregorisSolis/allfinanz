const OAuthClient = require('../../app/models/oauthClient');
const OAuthAuthorizationRequest = require('../../app/models/oauthAuthorizationRequest');
const OAuthAuthorizationCode = require('../../app/models/oauthAuthorizationCode');
const OAuthRefreshToken = require('../../app/models/oauthRefreshToken');
const OAuthAccessTokenRevocation = require('../../app/models/oauthAccessTokenRevocation');
const OAuthAccessToken = require('../../app/models/oauthAccessToken');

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
    },

    async revokeAccessToken(data) {
        return OAuthAccessTokenRevocation.findOneAndUpdate(
            { jti: data.jti },
            { $setOnInsert: data },
            { upsert: true, new: true }
        );
    },

    async isAccessTokenRevoked(jti, now = new Date()) {
        const [revoked, accessToken] = await Promise.all([
            OAuthAccessTokenRevocation.exists({ jti, expiresAt: { $gt: now } }),
            OAuthAccessToken.exists({ jti, expiresAt: { $gt: now }, revokedAt: { $ne: null } })
        ]);
        return Boolean(revoked || accessToken);
    },

    async createAccessToken(data) {
        return OAuthAccessToken.create(data);
    },

    async findAccessTokenByJti(jti) {
        return OAuthAccessToken.findOne({ jti });
    },

    async revokeAccessTokensByFamily(familyId, now) {
        return OAuthAccessToken.updateMany(
            { familyId, revokedAt: null, expiresAt: { $gt: now } },
            { $set: { revokedAt: now } }
        );
    },

    async revokeRefreshFamiliesForClientUser(userId, clientId, now) {
        const records = await OAuthRefreshToken.find({
            userId,
            clientId,
            revokedAt: null,
            expiresAt: { $gt: now }
        }).select('familyId').lean();
        const familyIds = [...new Set(records.map((record) => record.familyId))];
        if (familyIds.length) {
            await OAuthRefreshToken.updateMany(
                { familyId: { $in: familyIds }, revokedAt: null },
                { $set: { revokedAt: now } }
            );
            await OAuthAccessToken.updateMany(
                { familyId: { $in: familyIds }, revokedAt: null },
                { $set: { revokedAt: now } }
            );
        }
        return familyIds;
    }
};
