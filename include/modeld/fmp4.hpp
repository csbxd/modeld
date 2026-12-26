#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace modeld {
void write_fmp4_recording_duration(std::vector<std::uint8_t> &initialization, double seconds);
std::string fmp4_av1_codec(const std::vector<std::uint8_t> &initialization);
} // namespace modeld
