export function toMessagesRequest() {
  return { request: {}, carriesThinking: false };
}

export function readMessagesUsage() {
  return undefined;
}

export function toChatAnswer() {
  return {};
}

export class MessagesStream {
  usage = null;
  failed = false;

  push() {
    return [];
  }

  end() {
    return [];
  }
}
