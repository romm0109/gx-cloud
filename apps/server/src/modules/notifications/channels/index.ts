import type { DeliveryChannel } from '@graph-execution-cloud/db';
import { emailChannel } from './email.js';
import { pushChannel } from './push.js';
import { slackChannel } from './slack.js';
import type { ChannelSender } from './types.js';

export {
  PermanentDeliveryError,
  type ChannelSender,
  type DeliveryContext,
} from './types.js';

/** Outside channels by name. */
export const channelSenders: Partial<Record<DeliveryChannel, ChannelSender>> = {
  email: emailChannel,
  push: pushChannel,
  slack: slackChannel,
};
