"""Local JSON-lines CPU inference worker for the pinned multilingual-e5-small model."""

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
import tokenizers
from tokenizers import Tokenizer


MODEL_FILES = {
    "model_quantized.onnx": "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
    "tokenizer.json": "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
}


def emit(value):
    print(json.dumps(value, separators=(",", ":"), allow_nan=False), flush=True)


def main():
    directory = Path(sys.argv[1])
    for name, expected_hash in MODEL_FILES.items():
        with (directory / name).open("rb") as model_file:
            if hashlib.file_digest(model_file, "sha256").hexdigest() != expected_hash:
                raise ValueError(f"Wrong SHA-256 for {name}")

    tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=512)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    session = ort.InferenceSession(
        str(directory / "model_quantized.onnx"), sess_options=options,
        providers=["CPUExecutionProvider"],
    )

    def vector(kind, text):
        # E5 was trained with these English prefixes for all input languages.
        encoded = tokenizer.encode(f"{kind}: {text}")
        ids = np.asarray([encoded.ids], dtype=np.int64)
        mask = np.asarray([encoded.attention_mask], dtype=np.int64)
        types = np.asarray([encoded.type_ids], dtype=np.int64)
        hidden = session.run(["last_hidden_state"], {
            "input_ids": ids, "attention_mask": mask, "token_type_ids": types,
        })[0][0]
        # Pool only unmasked tokens. Singleton inference also keeps dynamic int8
        # quantization independent of the other texts in a host indexing batch.
        pooled = hidden[mask[0].astype(bool)].mean(axis=0)
        return (pooled / np.linalg.norm(pooled)).tolist()

    emit({"ready": {
        "provider": "CPUExecutionProvider", "onnxruntime": ort.__version__,
        "tokenizers": tokenizers.__version__, "numpy": np.__version__,
        "python": sys.version.split()[0], "sha256": MODEL_FILES,
        "intraOpThreads": 2, "interOpThreads": 1,
    }})
    for line in sys.stdin:
        request = json.loads(line)
        try:
            kind = request["kind"]
            if kind not in ("query", "passage"):
                raise ValueError("Invalid embedding input kind")
            vectors = [vector(kind, text) for text in request["texts"]]
            emit({"id": request["id"], "vectors": vectors})
        except Exception as error:
            emit({"id": request["id"], "error": str(error)})


if __name__ == "__main__":
    main()
