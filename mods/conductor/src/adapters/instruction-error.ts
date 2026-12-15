// 送信前の拒否だけを区別し、通信断で応答が無いときは重複を避ける。
export class InstructionRejected extends Error {}
