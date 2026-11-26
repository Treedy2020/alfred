// A handler may signal this only if it knows that the destination has not accepted the message.
export class NotDelivered extends Error {}
export class Unconfirmed extends Error {}
