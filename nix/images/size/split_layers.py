"""Split oversized Docker store layers without changing the order of paths."""

import argparse
import json
from collections.abc import Mapping
from itertools import accumulate


def split_layers(layers, sizes, cap, target):
    """Split the largest eligible group at its most byte-balanced contiguous cut.

    Equal group sizes and equal cut balances both favor the earliest position.
    The byte target is soft: groups at the cap and singletons stay intact.
    """
    if type(cap) is not int or cap < 0:
        raise ValueError("cap must be a non-negative integer")
    if type(target) is not int or target < 0:
        raise ValueError("target must be a non-negative integer")
    if not isinstance(layers, list) or len(layers) > cap:
        raise ValueError("layers must be a list within the store-layer cap")
    if not isinstance(sizes, Mapping):
        raise ValueError("sizes must map store paths to byte counts")
    for group in layers:
        if not isinstance(group, list):
            raise ValueError("each layer must be a list of store paths")
        for path in group:
            if not isinstance(path, str):
                raise ValueError("each store path must be a string")
            size = sizes.get(path)
            if type(size) is not int or size < 0:
                raise ValueError(f"missing or invalid byte count for {path}")

    result = [group.copy() for group in layers]
    while len(result) < cap:
        candidates = (
            (index, sum(sizes[path] for path in group))
            for index, group in enumerate(result)
            if len(group) > 1
        )
        largest = max(candidates, key=lambda item: item[1], default=None)
        if largest is None or largest[1] <= target:
            break
        index, total = largest
        group = result[index]
        prefixes = accumulate(sizes[path] for path in group[:-1])
        cut, _ = min(
            enumerate(prefixes, start=1), key=lambda item: abs(total - 2 * item[1])
        )
        result[index : index + 1] = [group[:cut], group[cut:]]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("attrs_json")
    parser.add_argument("layers_json")
    parser.add_argument("cap", type=int)
    parser.add_argument("target", type=int)
    args = parser.parse_args()

    sizes = {}
    with open(args.attrs_json, encoding="utf-8") as attrs_file:
        for node in json.load(attrs_file)["graph"]:
            path = node["path"]
            if path in sizes:
                raise ValueError(f"duplicate graph path: {path}")
            sizes[path] = node["narSize"]
    with open(args.layers_json, encoding="utf-8") as layers_file:
        layers = json.load(layers_file)
    print(json.dumps(split_layers(layers, sizes, args.cap, args.target)))


if __name__ == "__main__":
    main()
