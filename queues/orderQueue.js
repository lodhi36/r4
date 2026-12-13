/**
 * High-Speed Asynchronous Order Background Queue
 * Offloads heavy post-processing operations out of the HTTP request-response cycle:
 * - Supplier push dispatch
 * - Multi-socket broadcast
 * - FCM push notifications
 * - Background distance caching
 * 
 * Ensures HTTP responses return in <50ms!
 */

const EventEmitter = require('events');

class OrderQueue extends EventEmitter {
  constructor() {
    super();
    this.queue = [];
    this.isProcessing = false;

    this.on('new_job', () => {
      this.processNext();
    });
  }

  enqueue(type, payload, handler) {
    this.queue.push({ type, payload, handler, createdAt: Date.now() });
    setImmediate(() => this.emit('new_job'));
  }

  async processNext() {
    if (this.isProcessing || this.queue.length === 0) return;
    this.isProcessing = true;

    while (this.queue.length > 0) {
      const job = this.queue.shift();
      try {
        if (typeof job.handler === 'function') {
          await job.handler(job.payload);
        }
      } catch (err) {
        console.error(`⚠️ [ORDER_QUEUE] Job ${job.type} failed:`, err.message);
      }
    }

    this.isProcessing = false;
  }
}

const orderQueue = new OrderQueue();
module.exports = orderQueue;
