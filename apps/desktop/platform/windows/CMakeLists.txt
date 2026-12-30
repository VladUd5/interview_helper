cmake_minimum_required(VERSION 3.20)
project(ReplikaVirtualCamera LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT WIN32)
  message(FATAL_ERROR "ReplikaVirtualCamera DirectShow filter targets Windows only.")
endif()

add_library(ReplikaVirtualCamera SHARED
  DirectShowFilter.cpp
  DirectShowFilter.h
  ShmReader.h
  ReplikaVirtualCamera.def
)

target_compile_definitions(ReplikaVirtualCamera PRIVATE
  UNICODE
  _UNICODE
  WIN32_LEAN_AND_MEAN
  NOMINMAX
)

target_link_libraries(ReplikaVirtualCamera PRIVATE
  strmiids
  ole32
  oleaut32
  advapi32
  uuid
  winmm
)

set_target_properties(ReplikaVirtualCamera PROPERTIES
  OUTPUT_NAME "ReplikaVirtualCamera"
  PREFIX ""
)
