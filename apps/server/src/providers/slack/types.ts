export interface SlackSender {
  send(webhookUrl: string, text: string): Promise<void>;
}
