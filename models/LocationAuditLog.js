const mongoose = require('mongoose');

const LocationAuditLogSchema = new mongoose.Schema(
  {
    entityType: {
      type: String,
      enum: ['STORE', 'CUSTOMER_DROP', 'RIDER_LIVE'],
      required: true,
      index: true,
    },
    entityId: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      index: true,
    },
    entityName: {
      type: String,
      default: '',
    },
    changedBy: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      index: true,
    },
    changedByName: {
      type: String,
      default: '',
    },
    changedByRole: {
      type: String,
      required: true,
      index: true,
    },
    oldLocation: {
      type: Object,
      default: null,
    },
    newLocation: {
      type: Object,
      required: true,
    },
    accuracy: {
      type: Number,
      default: null,
    },
    reason: {
      type: String,
      default: 'Location updated',
    },
    ipAddress: {
      type: String,
      default: '',
    },
    userAgent: {
      type: String,
      default: '',
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
  }
);

LocationAuditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

module.exports = mongoose.model('LocationAuditLog', LocationAuditLogSchema);
