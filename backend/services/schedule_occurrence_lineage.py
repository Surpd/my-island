"""One-to-one matching of schedule occurrences by trusted lineage."""
from collections import defaultdict


def pair_occurrences(before, after):
    pending_before = {item["id"]: item for item in before}
    pending_after = {item["id"]: item for item in after}
    pairs = []
    for priority in range(3):
        left, right = defaultdict(set), defaultdict(set)
        for item in pending_before.values():
            for key in item["lineage"][priority]:
                left[key].add(item["id"])
        for item in pending_after.values():
            for key in item["lineage"][priority]:
                right[key].add(item["id"])
        candidates = defaultdict(set)
        reverse = defaultdict(set)
        for key in left.keys() & right.keys():
            if len(left[key]) == len(right[key]) == 1:
                first, second = next(iter(left[key])), next(iter(right[key]))
                candidates[first].add(second)
                reverse[second].add(first)
        for first, matches in candidates.items():
            if len(matches) == 1:
                second = next(iter(matches))
                if len(reverse[second]) == 1:
                    pairs.append((pending_before.pop(first), pending_after.pop(second)))
    return pairs, list(pending_before.values()), list(pending_after.values())
