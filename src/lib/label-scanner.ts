import { BrowserQRCodeReader, HTMLCanvasElementLuminanceSource } from '@zxing/browser';
import { BinaryBitmap, ChecksumException, DecodeHintType, FormatException, HybridBinarizer, NotFoundException } from '@zxing/library';

class CameraLabelReader extends BrowserQRCodeReader {
  private invertNextFrame = false;

  override decodeFromCanvas(canvas: HTMLCanvasElement) {
    const source = new HTMLCanvasElementLuminanceSource(canvas);
    // Alternate polarity so light-on-dark labels are readable with one decode per frame.
    const luminance = this.invertNextFrame ? source.invert() : source;
    this.invertNextFrame = !this.invertNextFrame;
    return this.decodeBitmap(new BinaryBitmap(new HybridBinarizer(luminance)));
  }
}

export function scanLabels(stream: MediaStream, video: HTMLVideoElement, onCode: (text: string) => void, onError: () => void) {
  const reader = new CameraLabelReader(new Map([[DecodeHintType.TRY_HARDER, true]]), { delayBetweenScanAttempts: 200 });
  return reader.decodeFromStream(stream, video, (result, error) => {
    if (result) onCode(result.getText());
    else if (error && !(error instanceof NotFoundException || error instanceof ChecksumException || error instanceof FormatException)) onError();
  });
}
