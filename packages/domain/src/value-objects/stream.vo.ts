import { Readable } from 'node:stream';

type StreamConsumer<T> = (data: T) => void | Promise<void>;
type StreamInitializer<T> = (stream: StreamData<T>) => void;

export class StreamData<T> {
  private readonly stream: Readable;
  private closed = false;
  private closeNotified = false;
  private readonly closeListeners = new Set<() => void>();

  constructor(initializer?: StreamInitializer<T>) {
    this.stream = new Readable({
      objectMode: true,
      read() {}
    });

    this.stream.once('close', () => {
      this.notifyClose();
    });

    initializer?.(this);
  }

  static create<T>(initializer?: StreamInitializer<T>): StreamData<T> {
    return new StreamData<T>(initializer);
  }

  get isClosed(): boolean {
    return this.closed || this.stream.destroyed;
  }

  write(data: T): void {
    this.ensureWritable();
    this.stream.push(data);
  }

  send(data: T): void {
    this.write(data);
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.stream.push(null);
    this.notifyClose();
  }

  end(): void {
    this.close();
  }

  fail(error: Error): void {
    this.closed = true;
    this.stream.destroy(error);
  }

  toReadable(): Readable {
    return this.stream;
  }

  onData(listener: StreamConsumer<T>): this {
    this.stream.on('data', listener as (chunk: unknown) => void);
    return this;
  }

  onEnd(listener: () => void): this {
    this.stream.on('end', listener);
    return this;
  }

  onError(listener: (error: Error) => void): this {
    this.stream.on('error', listener);
    return this;
  }

  onClose(listener: () => void): () => void {
    if (this.closeNotified) {
      listener();
      return () => {};
    }

    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  async consume(consumer: StreamConsumer<T>): Promise<void> {
    for await (const chunk of this.values()) {
      await consumer(chunk);
    }
  }

  async *values(): AsyncGenerator<T, void, void> {
    for await (const chunk of this.stream) {
      yield chunk as T;
    }
  }

  private notifyClose(): void {
    if (this.closeNotified) {
      return;
    }

    this.closeNotified = true;
    if (this.closeListeners.size === 0) {
      return;
    }

    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }

  private ensureWritable(): void {
    if (this.closed || this.stream.destroyed) {
      throw new Error('StreamData is already closed');
    }
  }
}
