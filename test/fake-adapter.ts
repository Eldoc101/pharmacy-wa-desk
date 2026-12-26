import { randomUUID } from 'node:crypto';
import type { ChannelAdapter, ChannelMessage, ChannelStatus } from '../src/channel.js';

export class FakeAdapter implements ChannelAdapter {
  readonly id = 'fake-test-number';
  current: ChannelStatus = { state: 'disconnected' };
  sendCount = 0;
  private handler?: (message: ChannelMessage) => Promise<void>;

  async connect() {
    this.current = { state: 'connected' };
  }

  async close() {
    this.current = { state: 'disconnected' };
  }

  status() {
    return this.current;
  }

  onIncoming(handler: (message: ChannelMessage) => Promise<void>) {
    this.handler = handler;
  }

  async deliver(message: ChannelMessage) {
    await this.handler?.(message);
  }

  async sendText(to: string, text: string): Promise<ChannelMessage> {
    this.sendCount++;
    return {
      direction: 'outgoing', conversation: 'direct', type: 'text', text,
      customerWaId: to.replace(/^\+/, ''), whatsappMessageId: randomUUID(), timestamp: new Date(),
    };
  }
}
