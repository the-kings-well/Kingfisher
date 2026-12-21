/**
 * The websockets that the add-on opened. A fake server answers through WebSocket.server(socket, data), and
 * sends with socket.receive(data).
 */
export const sockets = [];

export class WebSocket {
  static server = null;
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.readyState = 0;
    sockets.push(this);
    setImmediate(() => {
      if (!this.closed) {
        this.readyState = 1;
        this.onopen?.();
      }
    });
  }
  send(data) {
    this.sent.push(String(data));
    WebSocket.server?.(this, String(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  receive(data) {
    if (!this.closed) {
      this.onmessage?.({ data });
    }
  }
}
