// Ports: everything a use case needs from the outside world, as interfaces; the adapters implement them.

export interface Clock {
  now(): Date;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}
