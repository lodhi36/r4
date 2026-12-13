const mongoose = require('mongoose');

const supportKnowledgeBaseSchema = new mongoose.Schema(
  {
    question: {
      type: String,
      required: true,
      trim: true,
    },
    keywords: {
      type: [String],
      default: [],
    },
    answerEn: {
      type: String,
      required: true,
      trim: true,
    },
    answerHi: {
      type: String,
      default: '',
      trim: true,
    },
    answerHinglish: {
      type: String,
      default: '',
      trim: true,
    },
    role: {
      type: String,
      enum: ['customer', 'supplier', 'rider', 'all'],
      default: 'all',
      index: true,
    },
    category: {
      type: String,
      default: 'General',
      trim: true,
      index: true,
    },
    actionSuggestion: {
      type: String,
      enum: ['TRANSFER_SUPPORT', 'CANCEL_REQUEST', 'INITIATE_ORDER_TRANSFER', null],
      default: null,
    },
    priority: {
      type: Number,
      default: 10,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    isDefaultSeed: {
      type: Boolean,
      default: false,
    },
    seedKey: {
      type: String,
      sparse: true,
      index: true,
    },
    updatedBy: {
      type: String,
      default: 'system',
    },
  },
  {
    timestamps: true,
  }
);

supportKnowledgeBaseSchema.index({ role: 1, isActive: 1, priority: -1 });

module.exports = mongoose.model('SupportKnowledgeBase', supportKnowledgeBaseSchema);

