import { EventEmitter } from 'node:events';

/** 进程内事件总线：run 状态变化通过它推给 SSE 订阅者 */
export const bus = new EventEmitter();
bus.setMaxListeners(50);

export function publish(type, payload) {
  bus.emit('event', { type, at: new Date().toISOString(), payload });
}
